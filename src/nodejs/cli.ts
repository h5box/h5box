// The node command line (node_options.cc, much reduced): options before the
// script, the script or -e/-p code, its arguments; NODE_OPTIONS too. The
// result feeds the options binding (getOptionValue) and picks the main
// script (internal/main/*), as node.cc's StartExecution does.

import { haveNative } from './bindings/native.ts';

export interface CommandLine {
  /** Option values by flag name ('--eval', ...), as the options binding returns them. */
  options: Record<string, unknown>;
  /** process.execArgv. */
  execArgv: string[];
  /** process.argv before the bootstrap expands argv[1]: [argv0, script?, ...args]. */
  argv: string[];
  /** The builtin that runs the program (internal/main/...), or what node.cc does itself. */
  main: string | 'version' | 'help' | 'stdin-or-repl';
}

/** Every option Node reads with getOptionValue() whose default is not falsy. */
function defaults(): Record<string, unknown> {
  return {
    '--conditions': [],
    '--disable-warning': [],
    '--dns-result-order': '',
    // A string, as in Node: util.parseArgs() tells -e from a script by its length.
    '--eval': '',
    '--env-file': [],
    '--env-file-if-exists': [],
    '--experimental-default-type': '',
    '--experimental-detect-module': true,
    '--experimental-global-navigator': true,
    '--experimental-loader': [],
    '--experimental-require-module': true,
    // node:sqlite is there where SQLite is (HAVE_SQLITE): in the native library.
    '--experimental-sqlite': haveNative(),
    '--experimental-websocket': true,
    '--import': [],
    '--input-type': '',
    '--max-http-header-size': 16 * 1024,
    '--network-family-autoselection': true,
    '--network-family-autoselection-attempt-timeout': 250,
    '--require': [],
    '--require-module': true,
    '--secure-heap': 0,
    '--secure-heap-min': 2,
    '--stack-trace-limit': 10,
    '--test-coverage-exclude': [],
    '--test-coverage-include': [],
    '--test-name-pattern': [],
    '--test-reporter': [],
    '--test-reporter-destination': [],
    '--test-skip-pattern': [],
    '--test-isolation': 'process',
    '--test-global-setup': '',
    '--test-concurrency': 0,
    '--test-timeout': 0,
    '--test-shard': '',
    '--test-random-seed': 0,
    '--test-tag-filter': [],
    '--experimental-test-tag-filter': [],
    '--test-coverage-branches': 0,
    '--test-coverage-functions': 0,
    '--test-coverage-lines': 0,
    '--test-rerun-failures': '',
    '--bench-name-pattern': [],
    '--bench-reporter': [],
    '--bench-reporter-destination': [],
    '--unhandled-rejections': '',
    '--warnings': true,
    '--watch-path': [],
    '--watch-kill-signal': 'SIGTERM',
    '--deprecation': true,
    '--addons': true,
    '--global-search-paths': true,
    // Node 24's default: AsyncLocalStorage keeps its stores in the frame that asynccontext.ts carries.
    '--async-context-frame': true,
    '--diagnostic-dir': '',
    '--heapsnapshot-signal': '',
    '--localstorage-file': '',
    '--redirect-warnings': '',
    '--report-on-signal': 'SIGUSR2',
    // --- node tls (begin) ---
    // tls.DEFAULT_CIPHERS: Node's default list (DEFAULT_CIPHER_LIST_CORE); an empty one makes every TLS context fail.
    '--tls-cipher-list':
      'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:' +
      'ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:' +
      'ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:' +
      'DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA',
    // --- node tls (end) ---
    '--tls-keylog': '',
    '--use-env-proxy': false,
    '--vfs-load': '',
    '--experimental-config-file': '',
    '--experimental-package-map': '',
    '--title': '',
    '--icu-data-dir': '',
  };
}

const ALIASES: Record<string, string> = {
  '-e': '--eval',
  '-p': '--print',
  '-pe': '--print',
  '-r': '--require',
  '-i': '--interactive',
  '-c': '--check',
  '-v': '--version',
  '-h': '--help',
  '-C': '--conditions',
  '--loader': '--experimental-loader',
  '--es-module-specifier-resolution': '--experimental-specifier-resolution',
  '--prof-process': '--prof-process',
};

/** Options that take a value; arrays accumulate. */
const WITH_VALUE = new Set([
  '--eval', '--print', '--require', '--import', '--conditions', '--input-type', '--experimental-loader',
  '--unhandled-rejections', '--dns-result-order', '--disable-warning', '--env-file', '--env-file-if-exists',
  '--stack-trace-limit', '--max-http-header-size', '--title', '--redirect-warnings', '--watch-path',
  '--test-reporter', '--test-reporter-destination', '--test-name-pattern', '--test-skip-pattern',
  '--max-old-space-size', '--max-semi-space-size', '--stack-size', '--diagnostic-dir', '--icu-data-dir',
  '--inspect-port', '--debug-port', '--inspect-publish-uid',
]);

/** V8 options and others that only tune the native runtime: accepted and ignored. */
const IGNORED = /^--(max-old-space-size|max-semi-space-size|stack-size|expose-gc|expose_gc|harmony.*|no-opt|jitless|trace-.*|inspect-port|inspect-publish-uid|debug-port|perf-.*|no-node-snapshot|v8-.*|zero-fill-buffers|abort-on-uncaught-exception|allow-natives-syntax|single-threaded)$/;

/**
 * Node's inspector switches, with or without =[host:]port (there is nothing to listen on): set, they say where
 * to debug instead (bootstrap.ts), and --inspect-brk stops on the first line (bindings/inspector.ts).
 */
const INSPECT = /^--inspect(-brk|-wait)?$/;

/** Options Node does not list above are flags: false unless given. */
function withFlagDefaults(options: Record<string, unknown>): Record<string, unknown> {
  return new Proxy(options, {
    get: (target, key) => (key in target || typeof key !== 'string' || !key.startsWith('-') ? target[key as string] : false),
  });
}

export function parseCommandLine(argv: string[], env: string[]): CommandLine {
  const options = defaults();
  const execArgv: string[] = [];
  const nodeOptions = env.find((e) => e.startsWith('NODE_OPTIONS='))?.slice('NODE_OPTIONS='.length) ?? '';
  const fromEnv = splitNodeOptions(nodeOptions);
  const args = argv.slice(1);
  let i = 0;
  let codeGiven = false;
  const take = (list: string[], at: { i: number }, fromCli: boolean): boolean => {
    let arg = list[at.i];
    if (arg === '--' || arg === '-' || !arg.startsWith('-')) return false;
    if (fromCli) execArgv.push(arg);
    at.i++;
    let value: string | undefined;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      value = arg.slice(eq + 1);
      arg = arg.slice(0, eq);
    }
    let name = ALIASES[arg] ?? arg;
    let on: unknown = true;
    if (name.startsWith('--no-')) {
      name = `--${name.slice(5)}`;
      on = false;
    }
    if (INSPECT.test(name)) {
      options[name] = on;
      return true;
    }
    if (IGNORED.test(name)) {
      if (value === undefined && WITH_VALUE.has(name) && at.i < list.length) {
        if (fromCli) execArgv.push(list[at.i]);
        at.i++;
      }
      return true;
    }
    if (WITH_VALUE.has(name)) {
      if (value === undefined) {
        if (at.i >= list.length) throw new UsageError(`${arg} requires an argument`);
        value = list[at.i++];
        if (fromCli) execArgv.push(value);
      }
      if (name === '--eval' || name === '--print') {
        options['--eval'] = value;
        options['[has_eval_string]'] = true;
        if (name === '--print') options['--print'] = true;
        codeGiven = true;
      } else if (Array.isArray(options[name])) {
        (options[name] as string[]).push(value);
      } else if (typeof options[name] === 'number') {
        options[name] = Number(value);
      } else {
        options[name] = value;
      }
      return true;
    }
    if (name === '--print' && on) codeGiven = true;
    options[name] = on;
    return true;
  };
  const envCursor = { i: 0 };
  while (envCursor.i < fromEnv.length) if (!take(fromEnv, envCursor, false)) envCursor.i++;
  const cursor = { i };
  while (cursor.i < args.length && take(args, cursor, true));
  i = cursor.i;
  if (args[i] === '--') i++;

  const rest = args.slice(i);
  let main: string;
  if (options['--version']) main = 'version';
  else if (options['--help']) main = 'help';
  else if (codeGiven && !options['--interactive']) main = 'internal/main/eval_string';
  else if (options['--check'] && rest.length > 0 && rest[0] !== '-') main = 'internal/main/check_syntax';
  else if (options['--test']) main = 'internal/main/test_runner';
  else if (rest.length > 0 && rest[0] !== '-') main = 'internal/main/run_main_module';
  else if (options['--interactive']) main = 'internal/main/repl';
  else main = 'stdin-or-repl';
  if (rest[0] === '-') rest.shift();
  return { options: withFlagDefaults(options), execArgv, argv: [argv[0] ?? 'node', ...rest], main };
}

export class UsageError extends Error {}

/** NODE_OPTIONS as node_options.cc's ParseNodeOptionsEnvVar splits it: on spaces, but not in double quotes ("\\" escapes). */
export function splitNodeOptions(text: string): string[] {
  const out: string[] = [];
  let arg: string | null = null;
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quoted && i + 1 < text.length) arg = (arg ?? '') + text[++i];
    else if (c === '"') {
      quoted = !quoted;
      arg ??= '';
    } else if (c === ' ' && !quoted) {
      if (arg !== null) out.push(arg);
      arg = null;
    } else arg = (arg ?? '') + c;
  }
  if (arg !== null) out.push(arg);
  return out;
}
