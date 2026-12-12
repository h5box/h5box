// The on-demand userland: programs in demo/apps that the root filesystem image
// (tools/mkrootfs.mjs) carries like any other file, so that a box downloads
// one only when it first runs it (the image is read in chunks, on demand), and
// that take over BusyBox's commands of the same name: GNU coreutils, grep,
// sed, findutils and the rest (tools/toolchain/build-<name>.sh, docs/userland.md),
// ripgrep and fd (tools/toolchain/rust), and other multi-call programs (ffmpeg
// is also ffprobe).
//
// One line per program:
//   app       the program, demo/apps/<app>.wasm, installed as /usr/bin/<app>
//   commands  the names it answers to (links to it in /usr/bin); default [app]
//   scripts   commands that are a shell script around it: name -> body after #!/bin/sh
//   data      files it reads: demo/apps/<data>.tar.gz, unpacked at / (a line may be only data)
// A command is the same program wherever BusyBox (or the toolbox) put the name
// (/bin/ls, /usr/sbin/chroot, ...): those links point to /usr/bin/<name>, as on a
// system with a merged /usr. BusyBox keeps the rest, and `busybox <applet>` still
// runs its own. A line whose files are not in demo/apps adds nothing.

/** GNU coreutils 9.12, as tools/toolchain/build-coreutils.sh configures it (its coreutils.list). */
export const COREUTILS = `[ b2sum base32 base64 basename basenc cat chgrp chmod chown chroot cksum comm cp csplit cut
  date dd df dir dircolors dirname du echo env expand expr factor false fmt fold groups head
  hostid id install join link ln logname ls md5sum mkdir mkfifo mknod mktemp mv nice nl nohup
  nproc numfmt od paste pathchk pinky pr printenv printf ptx pwd readlink realpath rm rmdir seq
  sha1sum sha224sum sha256sum sha384sum sha512sum shred shuf sleep sort split stat stty sum sync
  tac tail tee test timeout touch tr true truncate tsort tty uname unexpand uniq unlink users
  vdir wc who whoami yes`.split(/\s+/);

// egrep and fgrep as Debian and Ubuntu install them: upstream's scripts (grep's src/egrep.sh) without
// the warning that they are obsolescent.
const grepAs = (option) => `cmd=\${0##*/}\nexec grep ${option} "$@"\n`;

export const ON_DEMAND = [
  { app: 'coreutils', commands: COREUTILS },
  { app: 'grep', scripts: { egrep: grepAs('-E'), fgrep: grepAs('-F') } },
  { app: 'sed' },
  { app: 'find' },
  { app: 'xargs' },
  { app: 'gawk', commands: ['gawk', 'awk'] },
  { app: 'diff' },
  { app: 'cmp' },
  { app: 'diff3' },
  { app: 'sdiff' },
  { app: 'patch' },
  { app: 'tar' },
  { app: 'make' },
  { app: 'xz', commands: ['xz', 'unxz', 'xzcat', 'lzma', 'unlzma', 'lzcat'] },
  { app: 'zstd', commands: ['zstd', 'unzstd', 'zstdcat'] },
  { app: 'jq' },
  { app: 'ps' },
  { app: 'pgrep', commands: ['pgrep', 'pkill'] },
  { app: 'free' },
  { app: 'uptime' },
  { app: 'file', data: 'file-magic' },
  { app: 'tree' },
  { app: 'zip' },
  { app: 'unzip', commands: ['unzip', 'zipinfo'] },
  { app: 'less' },
  { app: 'tput', data: 'terminfo' },
  { app: 'rsync' },
  { app: 'ssh' },
  { app: 'scp' },
  { app: 'ssh-keygen' },
  { app: 'column' },
  { app: 'envsubst' },
  // Built with the Rust toolchain (tools/toolchain/rust/build-ripgrep.sh, build-fd.sh).
  { app: 'rg' },
  { app: 'fd' },
  { data: 'tzdata' },
  { app: 'ffmpeg', commands: ['ffmpeg', 'ffprobe'] },
  // Desktop programs are only installed when named (mkrootfs's NAMED_ONLY).
  { app: 'foot' },
  { app: 'wordcraft' },
  { app: 'gridcraft' },
  { app: 'deckcraft' },
  { app: 'pdfcraft' },
  { app: 'modeling' },
  { app: 'cadcraft' },
  { app: 'photocraft' },
  // Font configuration and layers can be shared by multiple programs or selected directly.
  { data: 'foot-data' },
  { data: 'fonts-noto-sans-sc' },
  { data: 'fonts-office' },
];

/**
 * The commands the registered programs in `apps` (a set or map of app names) provide: name -> the file
 * that runs, /usr/bin/<app> (or /usr/bin/<name> for a script).
 */
export function onDemandCommands(apps) {
  const commands = new Map();
  for (const { app, commands: names = [app], scripts = {} } of ON_DEMAND) {
    if (!app || !apps.has(app)) continue;
    for (const name of names) commands.set(name, `/usr/bin/${app}`);
    for (const name of Object.keys(scripts)) commands.set(name, `/usr/bin/${name}`);
  }
  return commands;
}

/**
 * The image entries that make the registered programs in `apps` the commands of their names, given the
 * entries so far (BusyBox's or the toolbox's links among them), with their data: `unpack(name)` gives the
 * entries of demo/apps/<name>.tar.gz, or null when it is not there. The programs themselves are already
 * in /usr/bin, with every other app.
 */
export function onDemandEntries(apps, entries, unpack = () => null) {
  const out = [];
  for (const { app, commands = [app], scripts = {}, data } of ON_DEMAND) {
    if (app && !apps.has(app)) continue;
    if (data) out.push(...(unpack(data) ?? []));
    if (!app) continue;
    for (const name of commands) if (name !== app) out.push({ path: `/usr/bin/${name}`, type: 'symlink', target: app });
    for (const [name, body] of Object.entries(scripts)) out.push({ path: `/usr/bin/${name}`, data: `#!/bin/sh\n${body}`, mode: 0o755 });
  }
  const provided = onDemandCommands(apps);
  for (const e of entries) {
    const m = /^\/(?:bin|sbin|usr\/sbin)\/([^/]+)$/.exec(e.path);
    if (m && e.type === 'symlink' && provided.has(m[1])) out.push({ path: e.path, type: 'symlink', target: `/usr/bin/${m[1]}` });
  }
  return out;
}

// --- habits that cannot work here: an answer to act on instead of "command not found" ------------

// Lines for stderr, in single quotes: nothing in them is expanded.
const say = (...lines) => lines.map((l) => `echo '${l.replaceAll("'", "'\\''")}' >&2`).join('\n');
// They point to pip, npm and sqlite3 only where the image has python3, node or sqlite3.
const noPackages = (name, apps) =>
  `${say(
    `${name}: there is no system package manager here: this is h5box, a Linux in WebAssembly that runs no native binaries.`,
    `Use the programs already installed (see /etc/h5box/agent.md)${apps.has('python3') ? ', pip install for Python packages' : ''}${apps.has('node') ? ', npm install for Node.js ones' : ''}.`,
  )}\nexit 1\n`;
const noContainers = (name, apps) => {
  const kinds = [apps.has('python3') && 'Python', apps.has('node') && 'Node.js'].filter(Boolean);
  const instead = [apps.has('sqlite3') && 'sqlite3', kinds.length > 0 && `a ${kinds.join(' or ')} package`].filter(Boolean);
  return `${say(
    `${name}: there is no container runtime here: this box is itself a sandbox (h5box, Linux in WebAssembly).`,
    `Run the program directly in this shell${instead.length ? `; for a database use ${instead.join(', or ')}` : ''}.`,
  )}\nexit 1\n`;
};

/**
 * /usr/bin/<name> -> body after #!/bin/sh, in every image; what they suggest instead is among `apps` (a set
 * or map of app names, with 'node' for the Node.js runtime).
 */
export const shims = (apps) => ({
  // Everything in a box runs as root: sudo runs the command as it is (options dropped, VAR=value kept).
  sudo: [
    'shell=',
    'while [ $# -gt 0 ]; do',
    '  case $1 in',
    '    --) shift; break ;;',
    '    -u|-g|-p|-C|-h|-r|-t|-U|-D|-R|-T|--user|--group|--prompt|--chdir) shift 2 ;;',
    '    -i|-s|--login|--shell) shell=1; shift ;;',
    '    -v|-k|-K|--validate|--reset-timestamp|--remove-timestamp) exit 0 ;;',
    '    -l|--list) echo "User root may run the following commands on h5box:"; echo "    (ALL : ALL) NOPASSWD: ALL"; exit 0 ;;',
    '    -*) shift ;;',
    '    *) break ;;',
    '  esac',
    'done',
    'if [ $# -eq 0 ]; then',
    '  [ -n "$shell" ] && exec "${SHELL:-/bin/sh}"',
    '  echo "usage: sudo command [arg ...] (in this box everything already runs as root)" >&2; exit 1',
    'fi',
    'exec env "$@"',
    '',
  ].join('\n'),
  ...Object.fromEntries(['apt', 'apt-get', 'apt-cache', 'aptitude', 'yum', 'dnf', 'apk', 'pacman', 'zypper', 'brew', 'snap'].map((n) => [n, noPackages(n, apps)])),
  ...Object.fromEntries(['docker', 'docker-compose', 'podman'].map((n) => [n, noContainers(n, apps)])),
  ...Object.fromEntries(
    ['systemctl', 'service'].map((n) => [
      n,
      `${say(
        `${n}: there is no service manager (no systemd, no init scripts) here.`,
        'Start a server in the background instead, e.g. "cmd > /tmp/cmd.log 2>&1 &", and read its log file.',
      )}\nexit 1\n`,
    ]),
  ),
});

/** The image entries of the shims for an image of `apps`, where no program of the name is (`has(path)`). */
export function shimEntries(has, apps) {
  return Object.entries(shims(apps))
    .filter(([name]) => !has(`/usr/bin/${name}`))
    .map(([name, body]) => ({ path: `/usr/bin/${name}`, data: `#!/bin/sh\n${body}`, mode: 0o755 }));
}

// --- /usr/bin/ctl and /usr/share/doc/h5box/office-ctl.md: unified desktop window control ----------

/** Desktop programs that listen on a per-PID Unix control socket and accept `<app> ctl`. */
export const OFFICE_CTL_APPS = [
  {
    app: 'wordcraft',
    label: 'Documents',
    commandsHint: 'wordcraft-cli commands --json',
    offlineCommands: 'wordcraft-cli commands --json',
    liveCommands: 'wordcraft ctl engine.commands',
    commandsFormat: 'JSON array (`ctl commands wordcraft` passes `--json` by default; `wordcraft-cli commands` without `--json` prints plain text)',
    common: `file.new, file.open '{"path":...}', file.save, text.insert, document.inspect '{"text":true}', ui.inspect, app.quit '{"force":true}'`,
    commandsCase: 'if [ $# -eq 0 ]; then exec wordcraft-cli commands --json; else exec wordcraft-cli commands "$@"; fi',
  },
  {
    app: 'gridcraft',
    label: 'Spreadsheets',
    commandsHint: 'gridcraft-cli commands',
    offlineCommands: 'gridcraft-cli commands',
    liveCommands: 'gridcraft ctl engine.commands',
    commandsFormat: 'plain text by default (pass `--json` for JSON: `ctl commands gridcraft --json`)',
    common: `file.new, file.open '{"path":...}', file.save, cell.set, cell.get, ui.inspect, app.quit`,
    commandsCase: 'exec gridcraft-cli commands "$@"',
  },
  {
    app: 'deckcraft',
    label: 'Presentations',
    commandsHint: 'deckcraft-cli commands',
    offlineCommands: 'deckcraft-cli commands',
    liveCommands: 'deckcraft ctl engine.commands',
    commandsFormat: 'plain text (positional arg is a substring filter — `deckcraft-cli commands --json` silently returns empty output with exit 0; use `deckcraft ctl engine.commands` for JSON)',
    common: `file.new, file.open '{"path":...}', file.save, slide.new, document.inspect, ui.inspect, app.quit '{"save":true}'`,
    note: 'If a presentation has unsaved changes, `app.quit \'{}\'` opens a close-guard dialog (and a follow-up `app.quit` fails with `the closing guard has not finished`); `app.quit \'{"save":true}\'` fails on unnamed dirty decks (`not every presentation could be saved`) — save dirty decks first with `file.save \'{"path":"..."}\'`, then call `app.quit \'{}\'` (or `app.quit \'{"save":true}\'` when all open decks already have paths).',
    commandsCase: 'exec deckcraft-cli commands "$@"',
  },
  {
    app: 'pdfcraft',
    label: 'PDF',
    commandsHint: 'pdfcraft ctl ui.commands (live) | pdfcraft-cli tools (offline --cli)',
    offlineCommands: null,
    offlineCliTools: 'pdfcraft-cli tools',
    liveCommands: 'pdfcraft ctl ui.commands',
    commandsFormat: 'JSON-RPC reply from a live window (`ctl commands pdfcraft --cli` prints offline headless CLI tools as JSON)',
    common: `ui.state, ui.open '{"path":...}', ui.command '{"id":...}', ui.set, ui.screenshot, ui.quit`,
    commandsCase: [
      'if [ "${1:-}" = "--cli" ] || [ "${1:-}" = "--tools" ]; then shift; exec pdfcraft-cli tools "$@"; fi',
      'exec 3>&1',
      'rc=0',
      'err=$(pdfcraft ctl ui.commands "$@" 2>&1 1>&3 3>&-) || rc=$?',
      'exec 3>&-',
      '[ -n "$err" ] && printf \'%s\\n\' "$err" >&2',
      'if [ "$rc" -ne 0 ]; then',
      '  case "$err" in',
      '    *"no running PDF window"*)',
      "      echo \"ctl: 'pdfcraft ctl ui.commands' requires a running pdfcraft window; run 'pdfcraft-cli tools' (or 'ctl commands pdfcraft --cli') for headless CLI tools.\" >&2",
      '      ;;',
      '  esac',
      'fi',
      'exit "$rc"',
    ].join('\n        '),
  },
  {
    app: 'modeling',
    label: '3D Modeling',
    commandsHint: 'modeling-cli commands',
    offlineCommands: 'modeling-cli commands',
    liveCommands: 'modeling ctl engine.commands',
    commandsFormat: 'JSON array',
    common: `solid.box, solid.cylinder, document.inspect, ui.inspect, app.quit '{"force":true,"ask":false}'`,
    commandsCase: 'exec modeling-cli commands "$@"',
  },
  {
    app: 'cadcraft',
    label: 'CAD',
    commandsHint: 'cadcraft-cli commands',
    offlineCommands: 'cadcraft-cli commands',
    liveCommands: 'cadcraft ctl engine.commands',
    commandsFormat: 'JSON array',
    common: `circle, line, drawing.inspect, ui.inspect, app.quit`,
    commandsCase: 'exec cadcraft-cli commands "$@"',
  },
  {
    app: 'photocraft',
    label: 'Image Editor',
    commandsHint: 'photocraft-cli commands --json',
    offlineCommands: 'photocraft-cli commands --json',
    liveCommands: 'photocraft ctl engine.commands',
    commandsFormat: 'JSON array (`ctl commands photocraft` passes `--json` by default)',
    common: `layer.new.layer, edit.fill, ui.inspect, app.quit`,
    commandsCase: 'if [ $# -eq 0 ]; then exec photocraft-cli commands --json; else exec photocraft-cli commands "$@"; fi',
  },
];

const OFFICE_CTL_DOC_PATH = '/usr/share/doc/h5box/office-ctl.md';

/**
 * Image entries for `/usr/share/doc/h5box/office-ctl.md` and (when BusyBox or bash is installed)
 * `/usr/bin/ctl` when any ctl-capable desktop app is in `apps` (empty when none are installed).
 */
export function officeCtlEntries(apps) {
  const installed = OFFICE_CTL_APPS.filter((a) => apps.has(a.app));
  if (installed.length === 0) return [];
  const hasBusybox = apps.has('busybox');
  const hasBash = apps.has('bash');
  const hasPosixShell = hasBusybox || hasBash;
  const shebang = hasBusybox ? '#!/bin/sh' : '#!/bin/bash';
  const names = installed.map((a) => a.app).join(' ');
  const commandsTable = installed.map((a) => `  ${a.app.padEnd(11)} ${a.commandsHint}`).join('\n');
  const helpApps = installed
    .map((a) => {
      const cmdLine = a.offlineCommands
        ? `commands: ${a.offlineCommands}  |  live: ${a.liveCommands}`
        : `commands: ${a.liveCommands} (live)  |  offline CLI: ${a.offlineCliTools}`;
      return `  ${a.app.padEnd(11)} (${a.label})\n    ${cmdLine}\n    common:   ${a.common}`;
    })
    .join('\n');
  const helpText = [
    'ctl — drive running desktop windows over per-PID Unix control sockets',
    '',
    'USAGE:',
    '  ctl --list [<app>]                      list running windows (JSON lines)',
    '  ctl commands [<app>] [args...]          list available commands for <app>',
    '  ctl <app> --help                        show app-specific ctl help',
    '  ctl <app> --list                        list running windows of <app>',
    '  ctl <app> [--pid PID] <method> [json]   send one control request to <app>',
    '',
    'PROTOCOL & CLI OUTPUT:',
    '  Each running window listens on $XDG_RUNTIME_DIR/<app>/control-<pid>.sock',
    '  (fallback: $XDG_CONFIG_HOME/<app>/... or ~/.config/<app>/...).',
    '  Wire format: {"id":1,"method":"<method>","params":{...}} -> {"id":1,"ok":true,"result":...}',
    '  Success prints JSON on stdout (exit 0); errors exit 1 (office apps & cadcraft print plain text',
    '  on stderr with empty stdout; modeling & photocraft print JSON on stdout).',
    '  Without --pid, targets the newest live window; [json] defaults to {}.',
    '',
    'INSTALLED APPS:',
    helpApps,
    '',
    'NEXT STEPS:',
    '  ctl --list                              find live window PIDs',
    `  ctl commands ${installed[0].app.padEnd(26)} inspect available commands`,
    `  cat ${OFFICE_CTL_DOC_PATH}   read the full in-box reference`,
  ].join('\n');

  const commandsSummary = [
    'Usage: ctl commands <app> [args...]',
    '',
    'Installed apps and their native command-list invocations:',
    commandsTable,
  ].join('\n');

  const listAppCases = installed
    .map((a) => `        ${a.app}|${a.app}-cli)\n          exec ${a.app} ctl --list "$@"\n          ;;`)
    .join('\n');
  const commandsCases = installed
    .map((a) => `      ${a.app}|${a.app}-cli)\n        ${a.commandsCase}\n        ;;`)
    .join('\n');
  const forwardCases = installed
    .map((a) => `  ${a.app}|${a.app}-cli)\n    shift\n    exec ${a.app} ctl "$@"\n    ;;`)
    .join('\n');

  const script = [
    shebang,
    'set -u',
    'show_help() {',
    "  cat <<'EOF'",
    helpText,
    'EOF',
    '}',
    'show_commands_summary() {',
    "  cat <<'EOF'",
    commandsSummary,
    'EOF',
    '}',
    'resolve_sock_dir() {',
    '  if [ -n "${XDG_RUNTIME_DIR:-}" ]; then',
    '    sock_dir="$XDG_RUNTIME_DIR/$1"',
    '  elif [ "$1" = "photocraft" ] && [ -n "${PHOTOCRAFT_CONFIG_DIR:-}" ]; then',
    '    sock_dir="$PHOTOCRAFT_CONFIG_DIR"',
    '  elif [ "$1" = "cadcraft" ] && [ -n "${CADCRAFT_CONFIG_DIR:-}" ]; then',
    '    sock_dir="$CADCRAFT_CONFIG_DIR"',
    '  elif [ -n "${XDG_CONFIG_HOME:-}" ]; then',
    '    sock_dir="$XDG_CONFIG_HOME/$1"',
    '  elif [ -n "${HOME:-}" ]; then',
    '    sock_dir="$HOME/.config/$1"',
    '  else',
    '    sock_dir=""',
    '  fi',
    '}',
    'has_sock_candidates() {',
    '  [ -n "$1" ] || return 1',
    '  [ -d "$1" ] || return 1',
    '  [ -r "$1" ] || return 0',
    '  for _sock in "$1"/control-*.sock; do',
    '    if [ -e "$_sock" ] || [ -L "$_sock" ]; then',
    '      return 0',
    '    fi',
    '  done',
    '  return 1',
    '}',
    'case "${1:-}" in',
    '  ""|-h|--help|help)',
    '    show_help',
    '    exit 0',
    '    ;;',
    '  --list|list)',
    '    shift',
    '    if [ $# -gt 0 ]; then',
    '      app="$1"',
    '      shift',
    '      case "$app" in',
    '        -h|--help)',
    '          show_help',
    '          exit 0',
    '          ;;',
    listAppCases,
    '        *)',
    `          echo "ctl --list: unknown or uninstalled app '$app' (installed: ${names})" >&2`,
    '          exit 2',
    '          ;;',
    '      esac',
    '    fi',
    '    rc=0',
    '    exec 3>&1',
    `    for app in ${names}; do`,
    '      resolve_sock_dir "$app"',
    '      has_sock_candidates "$sock_dir" || continue',
    '      app_rc=0',
    '      err=$("$app" ctl --list 2>&1 1>&3 3>&-) || app_rc=$?',
    '      if [ "$app_rc" -ne 0 ]; then',
    "        [ -n \"$err\" ] && printf '%s\\n' \"$err\" >&2",
    '        rc=1',
    '      elif [ -n "$err" ]; then',
    '        case "$err" in',
    '          *"no running "*" windows") ;;',
    '          *)',
    "            printf '%s\\n' \"$err\" >&2",
    '            rc=1',
    '            ;;',
    '        esac',
    '      fi',
    '    done',
    '    exec 3>&-',
    '    exit "$rc"',
    '    ;;',
    '  commands)',
    '    shift',
    '    if [ $# -eq 0 ] || [ "$1" = "-h" ] || [ "$1" = "--help" ]; then',
    '      show_commands_summary',
    '      exit 0',
    '    fi',
    '    app="$1"',
    '    shift',
    '    case "$app" in',
    commandsCases,
    '      *)',
    `        echo "ctl commands: unknown or uninstalled app '$app' (installed: ${names})" >&2`,
    '        exit 2',
    '        ;;',
    '    esac',
    '    ;;',
    forwardCases,
    '  *)',
    `    echo "ctl: unknown command or app '$1' (installed: ${names}; run 'ctl --help')" >&2`,
    '    exit 2',
    '    ;;',
    'esac',
    '',
  ].join('\n');

  const helperSection = hasPosixShell
    ? [
        '## Unified `ctl` helper',
        '',
        '```sh',
        'ctl --help                                 # summary and installed apps',
        'ctl --list [<app>]                         # list live windows (JSON lines; skips apps with no socket)',
        'ctl commands                               # list each app command-discovery entry',
        'ctl commands <app>                         # print commands for <app>',
        'ctl <app> [--pid PID] <method> [params]    # forward to `<app> ctl ...`',
        '```',
        '',
      ]
    : [
        '## Direct `<app> ctl` usage',
        '',
        'This image has no POSIX shell (`busybox` or `bash`), so `/usr/bin/ctl` is not installed; invoke each app directly:',
        '',
        '```sh',
        '<app> ctl --help                           # app-specific ctl help',
        '<app> ctl --list                           # list live windows of <app> (JSON lines)',
        '<app> ctl [--pid PID] <method> [params]    # send one control request',
        '```',
        '',
      ];

  const doc = [
    '# Office & Desktop Window Control (`ctl`)',
    '',
    '## Wire protocol (Unix socket)',
    '',
    'Desktop apps in h5box listen on a per-PID Unix domain socket as soon as their window starts:',
    '',
    '- Socket path: `$XDG_RUNTIME_DIR/<app>/control-<pid>.sock` (typically `/run/user/0/<app>/control-<pid>.sock`; falls back to `$XDG_CONFIG_HOME/<app>/control-<pid>.sock` or `~/.config/<app>/control-<pid>.sock`).',
    '- Wire request (JSON-lines, one object per line): `{"id":1,"method":"<method>","params":{...}}`.',
    '- Wire reply (JSON-lines): `{"id":1,"ok":true,"result":...}` or `{"id":1,"ok":false,"error":"..."}`.',
    '- No TCP ports are opened and no token file is required over the local Unix socket.',
    '',
    '## CLI output & exit codes (`<app> ctl`)',
    '',
    '- Success (`ok: true`): prints the reply JSON line to **stdout** and exits `0`.',
    '- Error (`ok: false`, connection failure, or bad arguments): exits `1` (`photocraft ctl` exits `2` on CLI argument errors; `/usr/bin/ctl` exits `2` on unknown commands or uninstalled apps):',
    '  - `wordcraft`, `gridcraft`, `deckcraft`, `pdfcraft`, `cadcraft`: **stdout is empty**; plain-text `<app> ctl: <error>` goes to **stderr**.',
    '  - `modeling`, `photocraft`: prints the server error JSON line (`{"id":1,"ok":false,"error":"..."}`) to **stdout** (connection and usage errors go to **stderr**).',
    '- Missing `<method>` (`<app> ctl` with no arguments): `wordcraft`, `gridcraft`, `deckcraft`, `pdfcraft`, and `cadcraft` exit `1` and print usage to **stderr**; `modeling` and `photocraft` exit `0` and print usage to **stdout**.',
    '',
    ...helperSection,
    '## Installed apps',
    '',
    ...installed.flatMap((a) => [
      `### \`${a.app}\` (${a.label})`,
      '',
      ...(a.offlineCommands
        ? [
            `- Command list (offline / native): \`${a.offlineCommands}\`${hasPosixShell ? ` (unified: \`ctl commands ${a.app}\`)` : ''}`,
            `- Command list (live window): \`${a.liveCommands}\``,
          ]
        : [
            `- Command list (live window, requires a running \`${a.app}\` window): \`${a.liveCommands}\`${hasPosixShell ? ` (unified: \`ctl commands ${a.app}\`)` : ''}`,
            `- Offline CLI tools (headless): \`${a.offlineCliTools}\`${hasPosixShell ? ` (unified: \`ctl commands ${a.app} --cli\`)` : ''}`,
          ]),
      `- Output format: ${a.commandsFormat}`,
      `- Common methods: \`${a.common}\``,
      ...(a.note ? [`- Note: ${a.note}`] : []),
      '',
    ]),
  ].join('\n');

  const out = [{ path: OFFICE_CTL_DOC_PATH, data: doc, mode: 0o644 }];
  if (hasPosixShell) out.unshift({ path: '/usr/bin/ctl', data: script, mode: 0o755 });
  return out;
}

// --- /etc/h5box/agent.md: what an AI agent needs to know, read into its system prompt -------------

/** Runtimes and tools of their own (demo/apps) as the agent should know them: app -> description. */
const RUNTIMES = {
  bash: 'bash 5.3', python3: 'python3 3.14 with pip',
  node: 'node 26 with npm and npx (only if the host enables it, else "Permission denied")', git: 'git',
  curl: 'curl (HTTPS, HTTP/2)', sqlite3: 'sqlite3', lua: 'lua 5.4', vim: 'vim', ffmpeg: 'ffmpeg and ffprobe',
  // llama.wasm (tools/toolchain/build-llama.sh); its llama-* names are mkrootfs's CLI_ALIASES.
  llama: 'llama.cpp for local GGUF models: llama-cli, llama-server (OpenAI-compatible /v1 API), llama-bench',
};

/**
 * The text of /etc/h5box/agent.md for an image whose programs are `apps` (a set or map of app names, with
 * 'node' for the Node.js runtime): what this environment is, how commands run, what differs from Linux,
 * and what is installed, as the image has it. Every line goes into a model's prompt: kept short.
 */
export function agentNotes(apps) {
  const runtimes = Object.entries(RUNTIMES).filter(([app]) => apps.has(app)).map(([, text]) => text);
  // Each registered program by its commands; a large multi-call one (coreutils) by its name.
  const tools = ON_DEMAND.filter(({ app }) => app && app !== 'ffmpeg' && apps.has(app)).map(({ app, commands = [app], scripts = {} }) =>
    commands.length > 8 ? `${app} (GNU)` : [...commands, ...Object.keys(scripts)].join(' '),
  );
  const [bash, busybox, python, node] = ['bash', 'busybox', 'python3', 'node'].map((app) => apps.has(app));
  // The tool interface's shell session is bash, else BusyBox's ash (src/agent/shell.ts); the toolbox's
  // shell cannot hold one.
  const session = bash || busybox
    ? [
        `- In one persistent ${bash ? 'bash' : 'ash'} session, in /root. There is no terminal: TERM=dumb, PAGER=cat, and standard`,
        '  input is empty, so anything that prompts reads end of file: pass -y, --yes, --non-interactive.',
        '- Start long-running programs (dev servers, watchers) in the background with their output in a file,',
        `  e.g. \`${node ? 'npm run dev > /tmp/dev' : 'cmd > /tmp/cmd'}.log 2>&1 &\`, then read that file; never wait for them in the foreground.`,
      ]
    : [
        '- Only the bundled toolbox is installed. Its small shell cannot hold a session, so the shell tool fails',
        '  here; the file tools work. `sh` runs one command line at a time: pipes, redirection, ; && || and &,',
        '  but no if, for or $(...); `help` lists its commands.',
      ];
  const packages = [
    `- No system package manager (apt, yum, apk, brew, snap answer with a hint and fail).${python || node ? ` Use ${python ? 'pip' : 'npm'} for` : ''}`,
    ...(python && node
      ? ['  Python packages (pure-Python wheels only) and npm for Node.js packages (no native addons unless they', '  ship a WebAssembly build).']
      : python
        ? ['  Python packages (pure-Python wheels only).']
        : node
          ? ['  Node.js packages (no native addons unless they ship a WebAssembly build).']
          : []),
  ];
  const lines = [
    '# This machine: h5box',
    'A Linux-compatible system that runs entirely in WebAssembly inside a web browser (or Node.js): a sandbox,',
    'apart from the user\'s computer. Programs are WebAssembly; `uname -m` is wasm32. You are root.',
    '',
    '## How your commands run',
    ...session,
    '- A server listening on a TCP port is previewed for the user (the page shows it); check it from here',
    '  with `curl -s http://localhost:PORT/`. Name the port to the user.',
    '',
    '## What differs from a normal Linux',
    '- Native executables (x86_64, arm64), shared libraries and prebuilt release binaries cannot run.',
    ...packages,
    '- No containers, no service manager: docker, systemctl and service do not work; sudo just runs the',
    '  command. No C/C++ compiler, no Perl, Go, Rust or Java.',
    '- Programs are downloaded on their first run: the first use of a tool can take a moment.',
    '- Outbound network may be off or limited to HTTP(S) and TCP; there is no ping.',
    '- Locale: C, characters are UTF-8. Time zones: /usr/share/zoneinfo when installed; the clock is UTC.',
    '- Files live in memory: /tmp is cleared on reload; whether /root survives depends on the host page.',
    '- Serial devices (USB serial adapters, boards) are /dev/ttyUSB<n> only once the user has connected one in',
    '  the browser (the desktop menu: "Connect a serial device…"): with none there, ask the user to do that.',
    '',
    '## Installed',
  ];
  if (runtimes.length) lines.push(`- ${runtimes.join('; ')}.`);
  if (tools.length) lines.push(`- Full versions (GNU where GNU has one) of: ${tools.join(', ')}.`);
  if (OFFICE_CTL_APPS.some((a) => apps.has(a.app))) {
    lines.push(
      bash || busybox
        ? `- Drive running desktop windows with \`ctl --help\` and \`ctl commands <app>\` (guide: ${OFFICE_CTL_DOC_PATH}).`
        : `- Drive running desktop windows with \`<app> ctl --help\` (guide: ${OFFICE_CTL_DOC_PATH}).`,
    );
  }
  lines.push(
    busybox
      ? '- BusyBox provides the other usual commands (`busybox --list`); `busybox <command>` runs its version.'
      : '- The bundled toolbox provides the basic commands (`toolbox` lists them); `toolbox <command>` runs one.',
    '',
  );
  return lines.join('\n');
}
