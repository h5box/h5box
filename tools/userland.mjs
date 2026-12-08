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

// --- /etc/h5box/agent.md: what an AI agent needs to know, read into its system prompt -------------

/** Runtimes and tools of their own (demo/apps) as the agent should know them: app -> description. */
const RUNTIMES = {
  bash: 'bash 5.3', python3: 'python3 3.14 with pip',
  node: 'node 26 with npm and npx (only if the host enables it, else "Permission denied")', git: 'git',
  curl: 'curl (HTTPS, HTTP/2)', sqlite3: 'sqlite3', lua: 'lua 5.4', vim: 'vim', ffmpeg: 'ffmpeg and ffprobe',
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
  lines.push(
    busybox
      ? '- BusyBox provides the other usual commands (`busybox --list`); `busybox <command>` runs its version.'
      : '- The bundled toolbox provides the basic commands (`toolbox` lists them); `toolbox <command>` runs one.',
    '',
  );
  return lines.join('\n');
}
