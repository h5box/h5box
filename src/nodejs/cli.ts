// The node command line (node_options.cc, reduced): options before the
// script, the script or -e/-p code, its arguments; --env-file and NODE_OPTIONS too.
// The result feeds the options binding (getOptionValue) and picks the main
// script (internal/main/*), as node.cc's StartExecution does.

import { parseEnv } from './bindings/core.ts';
import { haveNative } from './lib.ts';

export interface CommandLine {
  /** Option values by flag name ('--eval', ...), as the options binding returns them. */
  options: Record<string, unknown>;
  /** process.execArgv (flags passed on the command line). */
  execArgv: string[];
  /** Flags from NODE_OPTIONS and the command line (getOptionsAsFlagsFromBinding). */
  allFlags: string[];
  /** Environment variables loaded from --env-file / --env-file-if-exists (not already in env). */
  extraEnv: Record<string, string>;
  /** process.argv before the bootstrap expands argv[1]: [argv0, script?, ...args]. */
  argv: string[];
  /** The builtin that runs the program (internal/main/...), or what node.cc does itself. */
  main: string | 'version' | 'help' | 'stdin-or-repl';
}

export interface EnvLoader {
  /** Reads a dotenv file; returns null when it does not exist. */
  readFile(path: string): string | null;
  /** Writes a non-fatal notice (e.g. missing --env-file-if-exists) to stderr. */
  warn(message: string): void;
}

/** Node's default TLS cipher list (DEFAULT_CIPHER_LIST_CORE). */
export const DEFAULT_TLS_CIPHERS =
  'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:' +
  'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:' +
  'ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:' +
  'DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';

/** Every Node CLI option with its typed default (null-prototype so Object.prototype cannot leak). */
function defaults(): Record<string, unknown> {
  return Object.assign(Object.create(null) as Record<string, unknown>, {
    // Boolean flags (default false unless noted)
    '--abort-on-uncaught-exception': false,
    '--addons': true,
    '--allow-addons': false,
    '--allow-child-process': false,
    '--allow-fs-read': [],
    '--allow-fs-vfs': false,
    '--allow-fs-write': [],
    '--allow-inspector': false,
    '--allow-net': false,
    '--allow-wasi': false,
    '--allow-worker': false,
    // Node 24+ default: AsyncLocalStorage keeps its stores in the frame that asynccontext.ts carries.
    '--async-context-frame': true,
    '--bench': false,
    '--bench-isolation': 'process',
    '--bench-name-pattern': [],
    '--bench-reporter': [],
    '--bench-reporter-destination': [],
    '--bench-samples': 30,
    '--bench-warmup': 10,
    '--build-snapshot': '',
    '--build-snapshot-config': '',
    '--check': false,
    '--compile-cache': '',
    '--completion-bash': false,
    '--conditions': [],
    '--cpu-prof': false,
    '--cpu-prof-dir': '',
    '--cpu-prof-interval': 1000,
    '--cpu-prof-name': '',
    '--deprecation': true,
    '--diagnostic-dir': '',
    '--disable-proto': '',
    '--disable-sigusr1': false,
    '--disable-warning': [],
    '--disallow-code-generation-from-strings': false,
    '--dns-result-order': '',
    '--enable-fips-indicator-events': false,
    '--enable-network-family-autoselection': true,
    '--enable-source-maps': false,
    '--entry-url': false,
    '--env-file': [],
    '--env-file-if-exists': [],
    // A string, as in Node: util.parseArgs() tells -e from a script by its length.
    '--eval': '',
    '--experimental-addon-modules': false,
    '--experimental-async-context-frame': true,
    '--experimental-bench': false,
    '--experimental-config-file': '',
    '--experimental-default-config-file': false,
    '--experimental-default-type': '',
    '--experimental-detect-module': true,
    '--experimental-dtls': false,
    '--experimental-eventsource': false,
    '--experimental-ffi': false,
    '--experimental-global-navigator': true,
    '--experimental-import-meta-resolve': false,
    '--experimental-import-text': false,
    '--experimental-inspector-network-resource': false,
    '--experimental-loader': [],
    '--experimental-network-inspection': false,
    '--experimental-package-map': '',
    '--experimental-permission': false,
    '--experimental-policy': '',
    '--experimental-print-required-tla': true,
    '--experimental-quic': false,
    '--experimental-require-module': true,
    '--experimental-sea-config': '',
    '--experimental-shadow-realm': false,
    '--experimental-specifier-resolution': '',
    // node:sqlite is there where SQLite is (HAVE_SQLITE): in the native library.
    '--experimental-sqlite': haveNative(),
    '--experimental-storage-inspection': false,
    '--experimental-stream-iter': false,
    '--experimental-strip-types': true,
    '--experimental-test-coverage': false,
    '--experimental-test-module-mocks': false,
    '--experimental-test-snapshots': false,
    '--experimental-test-tag-filter': [],
    '--experimental-transform-types': false,
    '--experimental-vfs': false,
    '--experimental-vm-modules': false,
    '--experimental-wasi-unstable-preview1': false,
    '--experimental-wasm-modules': false,
    '--experimental-web-worker': false,
    '--experimental-websocket': true,
    '--experimental-webstorage': haveNative(),
    '--expose-internals': false,
    '--extra-info-on-fatal-exception': true,
    '--force-async-hooks-checks': true,
    '--force-fips': false,
    '--frozen-intrinsics': false,
    '--global-search-paths': true,
    '--heap-prof': false,
    '--heap-prof-dir': '',
    '--heap-prof-interval': 512 * 1024,
    '--heap-prof-name': '',
    '--heapsnapshot-near-heap-limit': 0,
    '--heapsnapshot-signal': '',
    '--help': false,
    '--icu-data-dir': '',
    '--import': [],
    '--input-type': '',
    '--insecure-http-parser': false,
    '--inspect': false,
    '--inspect-brk': false,
    '--inspect-wait': false,
    '--interactive': false,
    '--localstorage-file': '',
    '--max-http-header-size': 16 * 1024,
    '--network-family-autoselection': true,
    '--network-family-autoselection-attempt-timeout': 500,
    // Negated forms that lib/ queries directly via getOptionValue('--no-...').
    '--no-addons': false,
    '--no-deprecation': false,
    '--no-experimental-global-navigator': false,
    '--no-experimental-websocket': false,
    '--openssl-config': '',
    '--openssl-legacy-provider': false,
    '--openssl-shared-config': false,
    '--pending-deprecation': false,
    '--perf-basic-prof': false,
    '--perf-basic-prof-only-functions': false,
    '--perf-prof': false,
    '--perf-prof-unwinding-info': false,
    '--permission': false,
    '--permission-audit': false,
    '--preserve-symlinks': false,
    '--preserve-symlinks-main': false,
    '--print': false,
    '--prof': false,
    '--prof-process': false,
    '--redirect-warnings': '',
    '--report-compact': false,
    '--report-directory': '',
    '--report-exclude-env': false,
    '--report-exclude-network': false,
    '--report-filename': '',
    '--report-on-fatalerror': false,
    '--report-on-signal': 'SIGUSR2',
    '--report-signal': 'SIGUSR2',
    '--report-uncaught-exception': false,
    '--require': [],
    '--require-module': true,
    '--secure-heap': 0,
    '--secure-heap-min': 2,
    '--security-revert': [],
    '--snapshot-blob': '',
    '--stack-trace-limit': 10,
    '--strip-types': true,
    '--test': false,
    '--test-concurrency': 0,
    '--test-coverage-branches': 0,
    '--test-coverage-exclude': [],
    '--test-coverage-functions': 0,
    '--test-coverage-include': [],
    '--test-coverage-include-all': false,
    '--test-coverage-lines': 0,
    '--test-force-exit': false,
    '--test-global-setup': '',
    '--test-isolation': 'process',
    '--test-name-pattern': [],
    '--test-only': false,
    '--test-randomize': false,
    '--test-random-seed': 0,
    '--test-reporter': [],
    '--test-reporter-destination': [],
    '--test-rerun-failures': '',
    '--test-shard': '',
    '--test-skip-pattern': [],
    '--test-tag-filter': [],
    '--test-timeout': 0,
    '--test-udp-no-try-send': false,
    '--test-update-snapshots': false,
    '--throw-deprecation': false,
    '--title': '',
    // --- node tls (begin) ---
    // tls.DEFAULT_CIPHERS: Node's default list (DEFAULT_CIPHER_LIST_CORE); an empty one makes every TLS context fail.
    '--tls-cipher-list': DEFAULT_TLS_CIPHERS,
    // --- node tls (end) ---
    '--tls-keylog': '',
    '--tls-max-v1.2': false,
    '--tls-max-v1.3': false,
    '--tls-min-v1.0': false,
    '--tls-min-v1.1': false,
    '--tls-min-v1.2': false,
    '--tls-min-v1.3': false,
    '--trace-deprecation': false,
    '--trace-event-categories': '',
    '--trace-event-file-pattern': '',
    '--trace-events-enabled': false,
    '--trace-exit': false,
    '--trace-promises': false,
    '--trace-require-module': '',
    '--trace-sigint': false,
    '--trace-sync-io': false,
    '--trace-tls': false,
    '--trace-uncaught': false,
    '--trace-warnings': false,
    '--unhandled-rejections': '',
    '--use-bundled-ca': false,
    '--use-env-proxy': false,
    '--use-openssl-ca': false,
    '--use-system-ca': false,
    '--v8-options': false,
    '--v8-pool-size': 0,
    '--version': false,
    '--vfs-load': '',
    '--warnings': true,
    '--watch': false,
    '--watch-kill-signal': 'SIGTERM',
    '--watch-path': [],
    '--watch-preserve-output': false,
    '--webstorage': haveNative(),
    '--zero-fill-buffers': false,
    // Internal presence markers queried via getOptionValue('[...]').
    '[has_bench_samples]': false,
    '[has_bench_warmup]': false,
    '[has_eval_string]': false,
    '[has_test_random_seed]': false,
    '[vfs_load_set]': false,
  });
}

const ALIASES: Record<string, string> = {
  '-e': '--eval',
  '-p': '--print',
  '-pe': '--print',
  '-ep': '--print',
  '-r': '--require',
  '-i': '--interactive',
  '-c': '--check',
  '-v': '--version',
  '-h': '--help',
  '-C': '--conditions',
  '--loader': '--experimental-loader',
  '--es-module-specifier-resolution': '--experimental-specifier-resolution',
};

/** Paired options whose values stay synchronized whenever either alias is set. */
const LINKED_ALIASES: [string, string][] = [
  ['--experimental-require-module', '--require-module'],
  ['--experimental-test-tag-filter', '--test-tag-filter'],
  ['--experimental-strip-types', '--strip-types'],
  ['--experimental-async-context-frame', '--async-context-frame'],
  ['--experimental-permission', '--permission'],
  ['--experimental-webstorage', '--webstorage'],
  ['--enable-network-family-autoselection', '--network-family-autoselection'],
];

/** Options whose negated form ('--no-<name>') is also queried directly via getOptionValue(). */
const NEGATED_MIRRORS = new Set([
  '--addons',
  '--deprecation',
  '--experimental-global-navigator',
  '--experimental-websocket',
]);

/** Options disallowed inside NODE_OPTIONS (node_options.cc kDisallowedInEnvvar). */
const DISALLOWED_IN_NODE_OPTIONS = new Set([
  '--version', '--help', '--eval', '--print', '--check', '--interactive',
  '--v8-options', '--expose-internals', '--test', '--bench',
  '--env-file', '--env-file-if-exists',
]);

/** V8 options that take a value when passed without '='. */
const V8_WITH_VALUE = new Set([
  '--max-old-space-size', '--max-semi-space-size', '--max-heap-size', '--stack-size',
  '--inspect-port', '--debug-port', '--inspect-publish-uid', '--gc-interval', '--random-seed',
]);

/** V8 / runtime-tuning options accepted and ignored. */
const IGNORED =
  /^--(max-old-space-size|max-semi-space-size|max-heap-size|huge-.*|stack-size|expose-gc|no-expose-gc|harmony.*|js-.*|no-opt|no-lazy|no-use-.*|no-concurrent-.*|jitless|minor-ms|gc-.*|stress-.*|predictable.*|verify-heap|always-.*|turbo-.*|trace-.*|track-heap-objects|interpreted-frames-native-stack|use-strict|inspect-port|inspect-publish-uid|debug-port|perf-.*|no-node-snapshot|v8-.*|allow-natives-syntax|allow-openssl-store|enable-sharedarraybuffer-per-context|single-threaded|random-seed|experimental-.*)$/;

/**
 * Node's inspector switches, with or without =[host:]port (there is nothing to listen on): set, they say where
 * to debug instead (bootstrap.ts), and --inspect-brk stops on the first line (bindings/inspector.ts).
 */
const INSPECT = /^--inspect(-brk|-wait)?$/;

/** Options that require --experimental-bench. */
const BENCH_OPTIONS = new Set([
  '--bench', '--bench-isolation', '--bench-name-pattern',
  '--bench-reporter', '--bench-reporter-destination', '--bench-samples', '--bench-warmup',
]);

/** Normalizes a CLI option name (`--foo_bar` -> `--foo-bar`) and resolves short aliases. */
function normalizeOpt(rawOpt: string): string {
  if (rawOpt in ALIASES) return ALIASES[rawOpt];
  if (rawOpt.startsWith('--')) return `--${rawOpt.slice(2).replace(/_/g, '-')}`;
  return rawOpt;
}

/** Whether option `name` takes a required value (based on its default type or V8_WITH_VALUE). */
function takesValue(options: Record<string, unknown>, name: string): boolean {
  if (name === '--print') return false; // -p / --print takes an optional value (unless -pe / =val)
  if (V8_WITH_VALUE.has(name)) return true;
  return name in options && typeof options[name] !== 'boolean';
}

/** Unescapes a leading `\-` passed to `-e` / `-p` so negative expressions are not parsed as flags. */
const unescapeEval = (code: string): string => (code.startsWith('\\-') ? code.slice(1) : code);

/** Scans CLI args up to `--` or the first positional to collect --env-file(-if-exists) entries in order. */
function collectEnvFiles(args: string[], options: Record<string, unknown>): { path: string; optional: boolean }[] {
  const files: { path: string; optional: boolean }[] = [];
  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (raw === '--' || raw === '-' || !raw.startsWith('-')) break;
    let opt = raw;
    let val: string | undefined;
    const eq = raw.indexOf('=');
    if (raw.startsWith('--') && eq > 0) {
      opt = raw.slice(0, eq);
      val = raw.slice(eq + 1);
    }
    const name = normalizeOpt(opt);
    if (name === '--env-file' || name === '--env-file-if-exists') {
      if (val === undefined) {
        if (i + 1 >= args.length) break;
        val = args[++i];
      }
      files.push({ path: val, optional: name === '--env-file-if-exists' });
    } else if (opt === '-pe' || opt === '-ep' || takesValue(options, name)) {
      if (val === undefined && i + 1 < args.length) i++;
    } else if (name === '--print' && val === undefined && i + 1 < args.length && !args[i + 1].startsWith('-')) {
      i++;
    }
  }
  return files;
}

export function parseCommandLine(argv: string[], env: string[], envLoader?: EnvLoader): CommandLine {
  const options = defaults();
  const execArgv: string[] = [];
  const allFlags: string[] = [];
  const extraEnv: Record<string, string> = Object.create(null);

  const existingEnv: Record<string, string> = Object.create(null);
  for (const e of env) {
    const eq = e.indexOf('=');
    if (eq > 0) existingEnv[e.slice(0, eq)] = e.slice(eq + 1);
  }

  const args = argv.slice(1);
  if (envLoader) {
    for (const entry of collectEnvFiles(args, options)) {
      const content = envLoader.readFile(entry.path);
      if (content === null) {
        if (entry.optional) envLoader.warn(`${entry.path} not found. Continuing without it.\n`);
        else throw new UsageError(`${entry.path}: not found`, 9);
      } else {
        const parsed = parseEnv(content);
        for (const k of Object.keys(parsed)) {
          if (!(k in existingEnv)) extraEnv[k] = parsed[k];
        }
      }
    }
  }

  const envGet = (key: string): string | undefined => (key in existingEnv ? existingEnv[key] : extraEnv[key]);

  const setOpt = (name: string, val: unknown): void => {
    options[name] = val;
    if (typeof val === 'boolean') {
      if (NEGATED_MIRRORS.has(name)) options[`--no-${name.slice(2)}`] = !val;
      for (const [a, b] of LINKED_ALIASES) {
        if (name === a) options[b] = val;
        else if (name === b) options[a] = val;
      }
    } else if (Array.isArray(val)) {
      for (const [a, b] of LINKED_ALIASES) {
        if (name === a) options[b] = val;
        else if (name === b) options[a] = val;
      }
    }
  };

  // Environment variables applied before NODE_OPTIONS and CLI flags (so CLI overrides them).
  if (envGet('NODE_NO_WARNINGS') === '1') setOpt('--warnings', false);
  if (envGet('NODE_PENDING_DEPRECATION') === '1') setOpt('--pending-deprecation', true);
  if (envGet('NODE_PRESERVE_SYMLINKS') === '1') setOpt('--preserve-symlinks', true);
  if (envGet('NODE_PRESERVE_SYMLINKS_MAIN') === '1') setOpt('--preserve-symlinks-main', true);
  const redirectWarnings = envGet('NODE_REDIRECT_WARNINGS');
  if (redirectWarnings) options['--redirect-warnings'] = redirectWarnings;

  const nodeOptionsText = envGet('NODE_OPTIONS') ?? '';
  let fromEnv: string[];
  try {
    fromEnv = splitNodeOptions(nodeOptionsText);
  } catch (err) {
    throw new UsageError((err as Error).message, 9);
  }

  let codeGiven = false;
  let benchOptionGiven = false;

  const take = (list: string[], at: { i: number }, fromCli: boolean): boolean => {
    const raw = list[at.i];
    if (!fromCli && raw === '--') throw new UsageError('-- is not allowed in NODE_OPTIONS', 9);
    if (raw === '--' || raw === '-' || !raw.startsWith('-')) return false;
    if (fromCli) execArgv.push(raw);
    allFlags.push(raw);
    at.i++;

    let rawOpt = raw;
    let value: string | undefined;
    const eq = raw.indexOf('=');
    if (raw.startsWith('--') && eq > 0) {
      value = raw.slice(eq + 1);
      rawOpt = raw.slice(0, eq);
    }

    const normalized = normalizeOpt(rawOpt);
    if (!fromCli && DISALLOWED_IN_NODE_OPTIONS.has(normalized)) {
      throw new UsageError(`${rawOpt} is not allowed in NODE_OPTIONS`, 9);
    }

    let name = normalized;
    let on = true;
    const isNegated = name.startsWith('--no-');
    if (isNegated) {
      const base = `--${name.slice(5)}`;
      if (base in options) {
        if (typeof options[base] !== 'boolean') {
          throw new UsageError(`${rawOpt} is an invalid negation because it is not a boolean option`, 9);
        }
        name = base;
        on = false;
      } else if (!IGNORED.test(name) && !IGNORED.test(base) && !INSPECT.test(base)) {
        throw new UsageError(`bad option: ${rawOpt}`, 9);
      } else {
        name = base;
        on = false;
      }
    }

    if (BENCH_OPTIONS.has(name)) benchOptionGiven = true;

    if (INSPECT.test(name)) {
      setOpt(name, on);
      return true;
    }

    if (name === '--print') {
      setOpt('--print', on);
      if (on) {
        if (value !== undefined) {
          options['--eval'] = value;
          options['[has_eval_string]'] = true;
          codeGiven = true;
        } else if (rawOpt === '-pe' || rawOpt === '-ep') {
          if (at.i >= list.length || list[at.i].startsWith('-')) throw new UsageError(`${rawOpt} requires an argument`, 9);
          const next = list[at.i++];
          if (fromCli) execArgv.push(next);
          allFlags.push(next);
          options['--eval'] = unescapeEval(next);
          options['[has_eval_string]'] = true;
          codeGiven = true;
        } else if (at.i < list.length && !list[at.i].startsWith('-')) {
          const next = list[at.i++];
          if (fromCli) execArgv.push(next);
          allFlags.push(next);
          options['--eval'] = unescapeEval(next);
          options['[has_eval_string]'] = true;
          codeGiven = true;
        }
      }
      return true;
    }

    if (V8_WITH_VALUE.has(name)) {
      if ((name === '--inspect-port' || name === '--debug-port') && value === '') {
        throw new UsageError(`${raw} requires an argument`, 9);
      }
      if (value === undefined) {
        if (at.i >= list.length) throw new UsageError(`${rawOpt} requires an argument`, 9);
        const next = list[at.i++];
        if (fromCli) execArgv.push(next);
        allFlags.push(next);
      }
      return true;
    }

    if (name in options) {
      if (typeof options[name] === 'boolean') {
        if (value !== undefined) throw new UsageError(`bad option: ${raw}`, 9);
        setOpt(name, on);
        return true;
      }
      if (value === undefined) {
        if (at.i >= list.length || (name === '--eval' && list[at.i].startsWith('-'))) {
          throw new UsageError(`${rawOpt} requires an argument`, 9);
        }
        value = list[at.i++];
        if (fromCli) execArgv.push(value);
        allFlags.push(value);
        if (name === '--eval') value = unescapeEval(value);
      }
      if (name === '--eval') {
        options['--eval'] = value;
        options['[has_eval_string]'] = true;
        codeGiven = true;
      } else if (Array.isArray(options[name])) {
        (options[name] as string[]).push(value);
        for (const [a, b] of LINKED_ALIASES) {
          if (name === a) (options[b] as string[]).push(value);
          else if (name === b) (options[a] as string[]).push(value);
        }
      } else if (typeof options[name] === 'number') {
        if (name === '--bench-samples' || name === '--bench-warmup') {
          if (!/^\d+$/.test(value)) throw new UsageError(`invalid value for ${name}: ${value}`, 9);
          const n = Number(value);
          if (name === '--bench-samples' && n === 0) throw new UsageError('--bench-samples must be greater than 0', 9);
          if (n > 0xffffffff) throw new UsageError(`${name} is out of range: ${value}`, 9);
          options[name] = n;
        } else {
          options[name] = Number(value);
        }
      } else {
        options[name] = value;
      }
      if (name === '--test-random-seed') options['[has_test_random_seed]'] = true;
      else if (name === '--bench-samples') options['[has_bench_samples]'] = true;
      else if (name === '--bench-warmup') options['[has_bench_warmup]'] = true;
      else if (name === '--vfs-load') options['[vfs_load_set]'] = true;
      return true;
    }

    if (IGNORED.test(normalized) || IGNORED.test(name)) {
      return true;
    }

    throw new UsageError(`bad option: ${rawOpt}`, 9);
  };

  if (envGet('NODE_USE_SYSTEM_CA') === '1') {
    options['--use-system-ca'] = true;
  }

  const envCursor = { i: 0 };
  while (envCursor.i < fromEnv.length) {
    if (!take(fromEnv, envCursor, false)) envCursor.i++;
  }
  const cursor = { i: 0 };
  while (cursor.i < args.length && take(args, cursor, true));
  let i = cursor.i;
  if (args[i] === '--') i++;

  if (options['--check'] && options['[has_eval_string]']) {
    throw new UsageError('either --check or --eval can be used, not both', 9);
  }
  if (options['--tls-min-v1.3'] && options['--tls-max-v1.2']) {
    throw new UsageError('either --tls-min-v1.3 or --tls-max-v1.2 can be used, not both', 9);
  }
  if (benchOptionGiven && !options['--experimental-bench']) {
    throw new UsageError('--experimental-bench is required', 9);
  }
  if (benchOptionGiven) {
    const isolation = options['--bench-isolation'];
    if (isolation !== 'process' && isolation !== 'none') {
      throw new UsageError(`invalid value for --bench-isolation: ${isolation}`, 9);
    }
    for (const pat of options['--bench-name-pattern'] as string[]) {
      try {
        new RegExp(pat);
      } catch {
        throw new UsageError(`invalid regular expression for --bench-name-pattern: ${pat}`, 9);
      }
    }
  }
  if (options['--bench']) {
    if (options['[has_eval_string]']) throw new UsageError('either --bench or --eval can be used, not both', 9);
    if (options['--interactive']) throw new UsageError('either --bench or --interactive can be used, not both', 9);
    if (options['--watch'] || (options['--watch-path'] as string[]).length > 0) {
      throw new UsageError('either --bench or --watch can be used, not both', 9);
    }
    if (options['--check']) throw new UsageError('either --bench or --check can be used, not both', 9);
    if (options['--test']) throw new UsageError('either --bench or --test can be used, not both', 9);
  }
  const protoMode = options['--disable-proto'];
  if (protoMode && protoMode !== 'delete' && protoMode !== 'throw') {
    throw new UsageError('invalid mode passed to --disable-proto', 12);
  }

  const rest = args.slice(i);
  let main: CommandLine['main'];
  if (options['--version']) main = 'version';
  else if (options['--help']) main = 'help';
  else if (codeGiven && !options['--interactive']) main = 'internal/main/eval_string';
  else if (options['--check']) main = 'internal/main/check_syntax';
  else if (options['--test']) main = 'internal/main/test_runner';
  else if (options['--bench']) main = 'internal/main/bench_runner';
  else if (rest.length > 0 && rest[0] !== '-') main = 'internal/main/run_main_module';
  else if (options['--interactive']) main = 'internal/main/repl';
  else main = 'stdin-or-repl';
  if (rest[0] === '-') rest.shift();
  return { options, execArgv, allFlags, extraEnv, argv: [argv[0] ?? 'node', ...rest], main };
}

/** Option metadata (types & aliases) exposed by internalBinding('options').getCLIOptionsInfo(). */
export function getCLIOptionsInfo(): {
  options: Map<string, { helpText: string; envVarSettings: number; type: number; defaultIsTrue: boolean }>;
  aliases: Map<string, string[]>;
} {
  const defs = defaults();
  const options = new Map<string, { helpText: string; envVarSettings: number; type: number; defaultIsTrue: boolean }>();
  for (const [k, v] of Object.entries(defs)) {
    if (!k.startsWith('--')) continue;
    const type = typeof v === 'boolean' ? 2 : typeof v === 'number' ? 4 : Array.isArray(v) ? 7 : 5;
    const envVarSettings = DISALLOWED_IN_NODE_OPTIONS.has(k) ? 1 : 0;
    options.set(k, { helpText: '', envVarSettings, type, defaultIsTrue: v === true });
  }
  const aliases = new Map<string, string[]>();
  for (const [alias, target] of Object.entries(ALIASES)) {
    aliases.set(alias, [target]);
  }
  return { options, aliases };
}

export class UsageError extends Error {
  readonly exitCode: number;
  constructor(message: string, exitCode = 9) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Options scoped to the main process (not allowed in explicit Worker execArgv, ignored in Worker NODE_OPTIONS). */
const PER_PROCESS_OPTIONS = new Set([
  '--title', '--v8-pool-size', '--icu-data-dir', '--openssl-config', '--openssl-shared-config',
  '--openssl-legacy-provider', '--use-openssl-ca', '--use-bundled-ca',
  '--secure-heap', '--secure-heap-min', '--force-fips', '--disable-sigusr1',
  '--diagnostic-dir', '--report-directory', '--report-filename', '--report-on-fatalerror',
  '--report-on-signal', '--report-signal', '--report-uncaught-exception', '--report-compact',
  '--report-exclude-env', '--report-exclude-network', '--max-http-header-size', '--dns-result-order',
  '--use-env-proxy', '--version', '--help', '--check', '--eval', '--print', '--interactive',
  '--test', '--bench', '--watch', '--build-snapshot', '--build-snapshot-config', '--snapshot-blob',
  '--v8-options', '--inspect', '--inspect-brk', '--inspect-wait', '--env-file', '--env-file-if-exists',
  '--compile-cache', '--prof', '--prof-process', '--completion-bash',
]);

function validateWorkerTokenList(tokens: string[], isNodeOptions: boolean): string[] {
  const options = defaults();
  const errors: string[] = [];
  for (let i = 0; i < tokens.length; ) {
    const raw = tokens[i++];
    if (raw === '--') {
      if (isNodeOptions) errors.push('-- is not allowed in NODE_OPTIONS');
      else break;
      continue;
    }
    if (!raw.startsWith('-') || raw === '-') {
      errors.push(isNodeOptions ? `${raw} is not allowed in NODE_OPTIONS` : raw);
      continue;
    }
    let rawOpt = raw;
    let value: string | undefined;
    const eq = raw.indexOf('=');
    if (raw.startsWith('--') && eq > 0) {
      value = raw.slice(eq + 1);
      rawOpt = raw.slice(0, eq);
    }
    const normalized = normalizeOpt(rawOpt);
    if (isNodeOptions && DISALLOWED_IN_NODE_OPTIONS.has(normalized)) {
      errors.push(`${rawOpt} is not allowed in NODE_OPTIONS`);
      continue;
    }
    let name = normalized;
    if (name.startsWith('--no-')) {
      const base = `--${name.slice(5)}`;
      if (base in options) {
        if (typeof options[base] !== 'boolean') {
          errors.push(`${rawOpt} is an invalid negation because it is not a boolean option`);
          continue;
        }
        name = base;
      } else if (isNodeOptions && (IGNORED.test(name) || IGNORED.test(base) || INSPECT.test(base))) {
        continue;
      } else {
        errors.push(isNodeOptions ? `${rawOpt} is not allowed in NODE_OPTIONS` : raw);
        continue;
      }
    }
    if (isNodeOptions) {
      if (INSPECT.test(name)) continue;
      if (V8_WITH_VALUE.has(name)) {
        if (value === undefined) {
          if (i >= tokens.length) errors.push(`${rawOpt} requires an argument`);
          else i++;
        }
        continue;
      }
      if (name in options) {
        if (typeof options[name] === 'boolean') {
          if (value !== undefined) errors.push(`${raw} is not allowed in NODE_OPTIONS`);
        } else if (value === undefined) {
          if (i >= tokens.length) errors.push(`${rawOpt} requires an argument`);
          else i++;
        }
        continue;
      }
      if (IGNORED.test(normalized) || IGNORED.test(name)) continue;
      errors.push(`${rawOpt} is not allowed in NODE_OPTIONS`);
    } else {
      if (PER_PROCESS_OPTIONS.has(name) || !(name in options)) {
        errors.push(raw);
        continue;
      }
      if (typeof options[name] === 'boolean') {
        if (value !== undefined) errors.push(raw);
      } else if (value === undefined) {
        if (i >= tokens.length) errors.push(`${rawOpt} requires an argument`);
        else i++;
      }
    }
  }
  return errors;
}

/** Validates explicit Worker execArgv and Worker NODE_OPTIONS (node_worker.cc). */
export function validateWorkerOptions(
  execArgv: string[] | undefined,
  nodeOptions: string | undefined,
): { invalidExecArgv?: string[]; invalidNodeOptions?: string[] } {
  const out: { invalidExecArgv?: string[]; invalidNodeOptions?: string[] } = {};
  if (execArgv !== undefined) {
    const errs = validateWorkerTokenList(execArgv, false);
    if (errs.length > 0) out.invalidExecArgv = errs;
  }
  if (nodeOptions) {
    let tokens: string[];
    try {
      tokens = splitNodeOptions(nodeOptions);
    } catch (err) {
      out.invalidNodeOptions = [(err as Error).message];
      return out;
    }
    const errs = validateWorkerTokenList(tokens, true);
    if (errs.length > 0) out.invalidNodeOptions = errs;
  }
  return out;
}

/** NODE_OPTIONS as node_options.cc's ParseNodeOptionsEnvVar splits it: on spaces, but not in double quotes ("\\" escapes). */
export function splitNodeOptions(text: string): string[] {
  const out: string[] = [];
  let arg: string | null = null;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quoted) {
      if (i + 1 >= text.length) throw new Error('invalid escape in NODE_OPTIONS');
      arg = (arg ?? '') + text[++i];
    } else if (c === '"') {
      quoted = !quoted;
      arg ??= '';
    } else if (c === ' ' && !quoted) {
      if (arg !== null) out.push(arg);
      arg = null;
    } else arg = (arg ?? '') + c;
  }
  if (quoted) throw new Error('unterminated string in NODE_OPTIONS');
  if (arg !== null) out.push(arg);
  return out;
}
