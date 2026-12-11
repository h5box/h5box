// h5box's command line, read (src/cli/main.ts runs what it says): options up to the command, which is the first
// argument that is not one (or what follows --). Nothing here touches the host or a box.

import type { KernelOptions } from '../kernel/kernel.ts';
import type { NetworkOption } from '../node/net.ts';

export const USAGE = `usage: h5box [options] [--] [command [args...]]

Runs command (default: a shell) in a box under Node.js. With a terminal on both stdin and stdout it gets that
terminal; otherwise stdin, stdout and stderr are this process's own, byte for byte (pipes, files).

  --rootfs FILE          boot from an image alone (.h5img); without a command, a login shell. Default: the
                         built-in toolbox (a shell and 37 commands)
  --image FILE           mount an image's files over the box's
  --add FILE             install a program (FILE.wasm as /usr/bin/FILE)
  --mount DIR:PATH[:ro]  the host directory DIR at PATH in the box, read and written in place (:ro, read-only);
                         regular files and directories only: no symlinks, modes or owners (docs/architecture.md)
  --copy DIR:PATH        a copy of DIR in the box's memory (symlinks and modes included); the host's stays untouched
  --volume DIR:PATH      a volume at PATH that the box keeps in the host directory DIR, across runs (docs/volumes.md)
  -w, --cwd PATH         the command's working directory (default /root)
  -e, --env NAME=VALUE   set a variable in the command's environment (NAME alone: this process's value)
  -t, --tty              give the command a terminal even when stdin or stdout is not one
  -T, --no-tty           no terminal even when there is one: stdin, stdout and stderr as they are
  --net direct           reach other hosts (TCP and UDP) with this machine's network (public addresses
                         only, unless --net-allow-private; 10.0.2.2 in the box is this machine's loopback)
  --net fetch            HTTP, HTTPS and WebSocket only, made with Node's fetch() (the browser's way, without CORS)
  --net URL              connect through a Wisp server (such as gateway/main.ts; UDP where it allows it)
  --dns HOST[:PORT]      a resolver for the record types the box's DNS server does not answer itself
                         (MX, TXT, SRV, ...), asked over TCP through the network
  --js-executables       let JavaScript executables run (the experimental Node.js runtime): they are
                         not sandboxed, their code runs in this Node.js process with all its access
  --arm64                let AArch64 Linux programs (ELF executables) run, the code they run often
                         translated to WebAssembly (docs/arm64-jit.md); persists cache unless --no-arm64-cache
  --arm64-no-jit         the same, every instruction interpreted
  --no-arm64-cache       disable on-disk AArch64 translation caching
  --arm64-cache-dir DIR  store persisted AArch64 translation cache files in DIR (overrides H5BOX_CACHE_DIR)
  --trace                log the kernel's debug messages
  --version              print h5box's version
  --help                 print this

Exit status: the command's, or 128 + the signal that ended it; 127 when it is not found, 126 when it cannot
run, 2 for what h5box itself could not do (an option, an image, a mount).
`;

/** A wrong command line: h5box says what and exits with 2. */
export class UsageError extends Error {}

/** A host directory and where it goes in the box: DIR, DIR:PATH, DIR:PATH:ro. */
export interface HostSpec {
  /** As given (a path of this host: relative to the current directory, or absolute; on Windows with its drive). */
  host: string;
  guest: string;
  readOnly: boolean;
}

/**
 * Reads DIR[:PATH][:ro|:rw] from the right: an access suffix, then the box's PATH, which starts at the last ":/" (so
 * DIR may have colons of its own). On Windows a drive (C:\a, C:/a) is DIR's, not a separator: C:\a\b:/work:ro.
 */
export function parseHostSpec(spec: string, platform: string = process.platform, defaultGuest = '/mnt'): HostSpec {
  let rest = spec;
  let readOnly = false;
  const access = /:(ro|rw)$/.exec(rest);
  if (access) {
    readOnly = access[1] === 'ro';
    rest = rest.slice(0, access.index);
  }
  const drive = platform === 'win32' && /^[A-Za-z]:/.test(rest) ? 2 : 0;
  const at = rest.lastIndexOf(':/');
  const [host, guest] = at >= drive ? [rest.slice(0, at), rest.slice(at + 1)] : [rest, defaultGuest];
  if (!host) throw new UsageError(`${spec}: no host directory`);
  return { host, guest, readOnly };
}

export interface CliOptions {
  rootfs?: string;
  images: string[];
  adds: string[];
  mounts: HostSpec[];
  copies: HostSpec[];
  volumes: HostSpec[];
  cwd?: string;
  /** NAME=VALUE, in the order given (a later one of a name wins). */
  env: [string, string][];
  /** true: a terminal; false: none; undefined: one when stdin and stdout are terminals. */
  tty?: boolean;
  network?: NetworkOption;
  jsExecutables: boolean;
  arm64: NonNullable<KernelOptions['arm64']>;
  trace: boolean;
  help: boolean;
  version: boolean;
  /** The command and its arguments; empty: the default shell. */
  command: string[];
}

/** Options that take a value (the next argument, or after "=": --cwd=/work). */
const VALUED = new Set(['--rootfs', '--image', '--add', '--mount', '--copy', '--volume', '--cwd', '--env', '--net', '--dns', '--arm64-cache-dir']);
const SHORT: Record<string, string> = { '-w': '--cwd', '-e': '--env', '-t': '--tty', '-T': '--no-tty', '-h': '--help' };

/** Reads h5box's arguments (process.argv after the script) on `platform`, with `env` (for -e NAME) this process's. */
export function parseArgs(argv: readonly string[], { env = process.env, platform = process.platform }: { env?: Record<string, string | undefined>; platform?: string } = {}): CliOptions {
  const o: CliOptions = { images: [], adds: [], mounts: [], copies: [], volumes: [], env: [], jsExecutables: false, arm64: false, trace: false, help: false, version: false, command: [] };
  let net: string | undefined;
  let netAllowPrivate = false;
  let dns: string | undefined;
  let arm64: 'jit' | 'interpret' | null = null;
  let arm64Cache = true;
  let arm64CacheDir: string | undefined;
  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === '--') {
      i++;
      break;
    }
    if (!arg.startsWith('-') || arg === '-') break;
    i++;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = SHORT[eq > 0 ? arg.slice(0, eq) : arg] ?? (eq > 0 ? arg.slice(0, eq) : arg);
    let value: string | undefined = eq > 0 ? arg.slice(eq + 1) : undefined;
    if (VALUED.has(flag)) {
      if (value === undefined) {
        if (i === argv.length) throw new UsageError(`${arg} needs a value`);
        value = argv[i++];
      }
    } else if (value !== undefined) throw new UsageError(`${flag} takes no value`);
    const v = value as string;
    switch (flag) {
      case '--rootfs':
        o.rootfs = v;
        break;
      case '--image':
        o.images.push(v);
        break;
      case '--add':
        o.adds.push(v);
        break;
      case '--mount':
        o.mounts.push(parseHostSpec(v, platform));
        break;
      case '--copy':
      case '--volume': {
        if (/:(ro|rw)$/.test(v)) throw new UsageError(`${flag} ${v}: no :ro or :rw (${flag === '--copy' ? "the copy is the box's own" : 'a volume is always writable'})`);
        const spec = parseHostSpec(v, platform, flag === '--copy' ? '/mnt' : '');
        if (!spec.guest) throw new UsageError(`${flag} ${v}: give the path in the box: DIR:PATH`);
        (flag === '--copy' ? o.copies : o.volumes).push(spec);
        break;
      }
      case '--cwd':
        if (!v.startsWith('/')) throw new UsageError(`${arg} ${v}: a path in the box, from /`);
        o.cwd = v;
        break;
      case '--env': {
        const at = v.indexOf('=');
        const name = at < 0 ? v : v.slice(0, at);
        if (!name) throw new UsageError(`${arg} ${v}: NAME=VALUE`);
        const val = at < 0 ? env[name] : v.slice(at + 1);
        if (val !== undefined) o.env.push([name, val]);
        break;
      }
      case '--tty':
      case '--no-tty':
        o.tty = flag === '--tty';
        break;
      case '--net':
        net = v;
        break;
      case '--net-allow-private':
        netAllowPrivate = true;
        break;
      case '--dns':
        dns = v;
        break;
      case '--js-executables':
        o.jsExecutables = true;
        break;
      case '--arm64':
      case '--arm64-no-jit':
        arm64 = flag === '--arm64' ? 'jit' : 'interpret';
        break;
      case '--no-arm64-cache':
        arm64Cache = false;
        break;
      case '--arm64-cache-dir':
        arm64CacheDir = v;
        break;
      case '--trace':
        o.trace = true;
        break;
      case '--help':
        o.help = true;
        break;
      case '--version':
        o.version = true;
        break;
      default:
        throw new UsageError(`unknown option ${arg}`);
    }
  }
  o.command = argv.slice(i);
  if (net === 'direct') o.network = { direct: true, allowPrivate: netAllowPrivate, dns };
  else if (net === 'fetch') o.network = { fetch: true };
  else if (net) o.network = { wisp: net, dns };
  if (arm64) o.arm64 = arm64 === 'interpret' ? { jit: false } : { cache: arm64Cache ? (arm64CacheDir ? { dir: arm64CacheDir } : true) : false };
  return o;
}
