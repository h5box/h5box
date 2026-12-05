'use strict';
// Stand-ins for native npm packages that publish no build for the box's
// platform. A box is linux-wasm32 (process.arch is wasm32), so npm installs
// the WebAssembly builds napi-rs packages publish (rolldown's), but some
// packages need a native build that does not exist for wasm32 and fail,
// although a WebAssembly build of the same code is published under another
// name (lightningcss-wasm, esbuild-wasm, @rollup/wasm-node), or their command
// has a JavaScript equivalent (TypeScript 7's compiler is a Go port of
// TypeScript 6). They fail in one of three ways, one table each:
//
//   PACKAGES     the package loads a platform package that does not exist:
//                a package of that name in /usr/lib/node, Node's global
//                folder, stands in. require() looks there last, and in a box
//                import and import.meta.resolve do too (bindings/esm.ts).
//   FILES        a file of the package throws on a platform it does not know
//                as it loads: the runtime's CommonJS loader runs the file as
//                usual and, if it throws, gives it the stand-in's exports
//                instead (bindings/modules.ts).
//   EXECUTABLES  the package runs a native executable for the platform, or
//                the one an environment variable names: every Node process in
//                the box that does not set the variable itself gets it, naming
//                a script in /usr/lib/h5box/bin that runs the stand-in.
//
// This file is not part of the runtime bundle: tools/mkrootfs.mjs installs it
// as /usr/lib/h5box/standins.cjs, with the packages, the scripts, and
// standins.json next to it, which lists the variables and the files for the
// runtime. No node_modules directory outside the project: npm takes the
// nearest one for the project's root. The project's own files stay as they
// are. When a stand-in is first used it installs what it needs, of the version
// that goes with the package's, with the box's npm into the user's cache
// directory ($XDG_CACHE_HOME or ~/.cache, then h5box/standins/<spec>), once.
//
// Adding one: an entry below. `for` is the package that needs the native
// build, `install(version)` the npm spec to install (version is `for`'s
// installed version), `override(version)` what to put in package.json to do
// without the stand-in, and how the installed package is used: `exports` with
// `binding(dir)` (the native module's functions, taken from what binding()
// returns for the installed package's directory), `commands` (name -> script
// in that directory, run in place of the missing executable; an executable's
// entry also has `env`, the variable, and may have `versionFrom(args)`) or
// `file` (the module in that directory whose exports the failed file gets).
// An entry with only `missing` explains why there is nothing to stand in; a
// file's with `explain()` does not run at all: it prints why and exits with 1,
// and one with `instead(dir)` does not run either: its module gets what that
// returns (the runtime calls enter() before the file's code); one with
// `wrap(exports)` runs, and its module gets what that returns. A binding without
// `exports` is the installed package itself (a napi-rs WebAssembly build, see
// napiWasi). `file` may also be a function of the directory that returns the
// exports. An entry may say `why` the package needs a stand-in and the `role`
// of what is installed, for the messages. When the package cannot be installed,
// a binding with `exports` still loads (loaders tend to swallow errors and
// report a missing file instead) and each function throws the reason; one
// without throws it; a command prints it and exits with 1; a file throws it.
//
// ALTERNATIVES says what to use instead of native packages that have no
// WebAssembly build at all: node-gyp's stand-in (an install that compiles an
// addon) and the runtime's process.dlopen (a .node file of machine code) say so.

const fs = require('node:fs');
const path = require('node:path');

const lightningcss = {
  for: 'lightningcss',
  // The same Rust code built for WebAssembly, versioned with lightningcss; its Node entry loads synchronously.
  install: (version) => `lightningcss-wasm@${version}`,
  exports: ['transform', 'transformStyleAttribute', 'bundle', 'bundleAsync'],
  binding: (dir) => require(path.join(dir, 'wasm-node.cjs')),
  override: (version) => `"overrides": { "lightningcss": "npm:lightningcss-wasm@${version}" }`,
};

/**
 * A napi-rs package's WebAssembly build. napi-rs builds a package for wasm32-wasi (WASI, with Node-API through
 * emnapi) as `<binding>-wasm32-wasi`, versioned with the package, and the package's loader requires it by that name
 * when there is no native build for the platform. npm installs it when the package lists it in optionalDependencies
 * (rolldown, Tailwind CSS's oxide, Rspack do); these publish it but leave it out, so npm never installs it.
 */
const napiWasi = (pkg, name) => ({
  for: pkg,
  why: `publishes its WebAssembly build as ${name} but leaves it out of the packages npm installs`,
  role: 'for it',
  install: (version) => `${name}@${version}`,
  override: (version) => `"dependencies": { "${name}": "${version}" }`,
});

// @parcel/watcher/index.js requires @parcel/watcher-<platform>-<arch>-<libc>. @parcel/watcher-wasm is the same C++
// code for WebAssembly (it watches with fs.watch, inotify in a box); its exports wrap the native functions the same
// way @parcel/watcher's do, and wrapping them again changes nothing. It is versioned with @parcel/watcher, but its
// builds from 2.5.4 on (2.6.0 is the newest) do not export the function table that napi-wasm calls back through,
// and fail on the first event anywhere: 2.5.1, the newest that works, stands in for every version (same API).
const WATCHER_WASM = '@parcel/watcher-wasm@2.5.1';
const parcelWatcher = {
  for: '@parcel/watcher',
  install: () => WATCHER_WASM,
  exports: ['subscribe', 'unsubscribe', 'writeSnapshot', 'getEventsSince'],
  binding: (dir) => require(path.join(dir, 'index.cjs')),
  override: () => `"overrides": { "@parcel/watcher": "npm:${WATCHER_WASM}" }`,
};

/** A napi-rs package without a WebAssembly build: its loader requires this name last, and gets the reason. */
const noWasm = (pkg, instead) => ({ for: pkg, missing: `${pkg} publishes no WebAssembly build, so it cannot run in a box (linux-wasm32); ${instead}` });

const PACKAGES = {
  // lightningcss/node/index.js requires lightningcss-<platform>-<arch>-<libc>; detect-libc finds no libc in a box (gnu).
  'lightningcss-linux-wasm32-gnu': lightningcss,
  'lightningcss-linux-wasm32-musl': lightningcss,
  '@parcel/watcher-linux-wasm32-glibc': parcelWatcher,
  '@parcel/watcher-linux-wasm32-musl': parcelWatcher,
  '@oxc-parser/binding-wasm32-wasi': napiWasi('oxc-parser', '@oxc-parser/binding-wasm32-wasi'),
  '@oxc-transform/binding-wasm32-wasi': napiWasi('oxc-transform', '@oxc-transform/binding-wasm32-wasi'),
  '@oxc-minify/binding-wasm32-wasi': napiWasi('oxc-minify', '@oxc-minify/binding-wasm32-wasi'),
  // unrs-resolver (jest, eslint-plugin-import-x) installs its own with napi-postinstall; not when scripts are off.
  '@unrs/resolver-binding-wasm32-wasi': napiWasi('unrs-resolver', '@unrs/resolver-binding-wasm32-wasi'),
  '@node-rs/argon2-wasm32-wasi': napiWasi('@node-rs/argon2', '@node-rs/argon2-wasm32-wasi'),
  '@node-rs/bcrypt-wasm32-wasi': napiWasi('@node-rs/bcrypt', '@node-rs/bcrypt-wasm32-wasi'),
  '@node-rs/xxhash-wasm32-wasi': napiWasi('@node-rs/xxhash', '@node-rs/xxhash-wasm32-wasi'),
  '@node-rs/crc32-wasm32-wasi': napiWasi('@node-rs/crc32', '@node-rs/crc32-wasm32-wasi'),
  '@napi-rs/image-wasm32-wasi': napiWasi('@napi-rs/image', '@napi-rs/image-wasm32-wasi'),
  '@napi-rs/canvas-wasm32-wasi': noWasm('@napi-rs/canvas', 'a canvas in WebAssembly is canvaskit-wasm (Skia, another API)'),
  '@ast-grep/napi-wasm32-wasi': noWasm('@ast-grep/napi', 'web-tree-sitter parses the same languages (another API)'),
  // TypeScript 7's tsc (Go) execs <this package>/lib/tsc. TypeScript 6.0 is the JavaScript release it was ported
  // from, with the same checks and options.
  '@typescript/typescript-linux-wasm32': {
    for: 'typescript',
    install: () => 'typescript@~6.0.3',
    commands: { tsc: 'bin/tsc' },
    override: () => '"devDependencies": { "typescript": "~6.0.3" }',
  },
  // oxlint (Rust, napi-rs) publishes native builds only.
  '@oxlint/binding-wasm32-wasi': {
    for: 'oxlint',
    missing: 'oxlint publishes no WebAssembly build, so it cannot run in a box (linux-wasm32); ESLint can lint the project instead (npm create vite@latest -- --template react-ts --eslint, or choose ESLint when asked)',
  },
};

/**
 * @swc/core's native binding (binding.js, which @swc/core's index.js requires without a fallback) on @swc/wasm: the
 * same compiler for WebAssembly, released with every version of @swc/core, with the JavaScript API instead of the
 * binding's (which takes options as JSON in a Buffer, and gives and takes syntax trees as JSON). What @swc/wasm
 * lacks (bundle, analyze, the mangle name cache) throws when called.
 */
function swcBinding(dir) {
  const swc = require(dir);
  const opts = (buf) => (buf ? JSON.parse(buf.toString()) : {});
  const read = (file) => fs.readFileSync(file, 'utf8');
  const sync = {
    transformSync: (src, isModule, o) => swc.transformSync(isModule ? JSON.parse(src) : src, opts(o)),
    transformFileSync: (file, _isModule, o) => swc.transformSync(read(file), { filename: file, ...opts(o) }),
    parseSync: (src, o) => JSON.stringify(swc.parseSync(src, opts(o))),
    parseFileSync: (file, o) => JSON.stringify(swc.parseSync(read(file), opts(o))),
    printSync: (program, o) => swc.printSync(JSON.parse(program), opts(o)),
    minifySync: (src, o, isJson) => swc.minifySync(isJson ? JSON.parse(src.toString()) : src.toString(), opts(o)),
  };
  const binding = { getTargetTriple: () => 'wasm32-wasip1', initCustomTraceSubscriber() {}, ...sync };
  for (const [name, fn] of Object.entries(sync)) binding[name.slice(0, -'Sync'.length)] = async (...args) => fn(...args);
  for (const name of ['bundle', 'analyze', 'newMangleNameCache']) {
    binding[name] = () => {
      throw new Error(`h5box: @swc/core runs on @swc/wasm in a box (linux-wasm32), which has no ${name}()`);
    };
  }
  return binding;
}

const FILES = {
  '@swc/core/binding.js': {
    for: '@swc/core',
    install: (version) => `@swc/wasm@${version}`,
    file: swcBinding,
    // @swc/core's own install script puts @swc/wasm next to it when it can.
    local: true,
    override: (version) => `"dependencies": { "@swc/wasm": "${version}" }`,
  },
  // npm runs node-gyp to compile a package's addon when the package has no prebuilt one for the platform (an install
  // script that runs it, node-gyp-build or prebuild-install falling back to it, a binding.gyp and no script). In a box
  // it would run Python's gyp and then fail for want of a compiler, in ways that say nothing useful. Whichever copy
  // runs (npm's, the project's), its bin/node-gyp.js does not run: this says why and exits with 1. better-sqlite3 12
  // and older build their addon in their install script when no prebuilt one downloads: that one ends with 0, for
  // their stand-in (over node:sqlite) needs no addon.
  'node-gyp/bin/node-gyp.js': {
    for: 'node-gyp',
    explain() {
      const pkg = process.env.npm_package_name;
      if (pkg === 'better-sqlite3' && process.env.npm_lifecycle_event === 'install') {
        try {
          require('node:sqlite');
          process.stderr.write('h5box: better-sqlite3 runs over node:sqlite in a box; skipping native addon build\n');
          process.exit(0);
        } catch {}
      }
      const who = pkg ? `${pkg}${process.env.npm_package_version ? `@${process.env.npm_package_version}` : ''} compiles a native addon with node-gyp, which` : 'node-gyp';
      return `h5box: ${who} cannot work in a box: a box has no C/C++ compiler, and a native addon is machine code ` +
        `for a real CPU, while a box runs WebAssembly only (process.arch is wasm32).\n${advice(pkg)}\n`;
    },
  },
  // sass-embedded runs Dart Sass's native compiler and talks to it (the embedded protocol). For a platform without
  // one, npm installs sass-embedded-all-unknown, Dart Sass compiled to JavaScript, which cannot speak that protocol:
  // every compile fails. sass is that same JavaScript build with the same API, versioned with sass-embedded (that
  // package depends on it): its exports are sass-embedded's in a box, whose own code does not run.
  'sass-embedded/dist/lib/index.js': {
    for: 'sass-embedded',
    install: (version) => `sass@${version}`,
    local: true,
    instead: (dir) => require(dir),
    override: (version) => `"devDependencies": { "sass": "${version}" }`,
  },
  // better-sqlite3 13 ships prebuilt addons for six platforms and no install script: when a Database is opened, its
  // getBinding finds none for a box and requires a .node file that is not there. The stand-in is a binding with
  // better-sqlite3's addon interface over node:sqlite (betterSqlite3), which better-sqlite3's own JavaScript uses
  // as it is. A nativeBinding the program passes is used as it is.
  // getBinding runs for each Database opened: one addon for each copy of better-sqlite3, as a .node file would be.
  'better-sqlite3/lib/binding.js': {
    for: 'better-sqlite3',
    wrap: (exports) => {
      let addon = null;
      return {
        ...exports,
        getBinding(nativeBinding) {
          try {
            return exports.getBinding(nativeBinding);
          } catch (error) {
            if (nativeBinding != null) throw error;
            return (addon ??= betterSqlite3(error));
          }
        },
      };
    },
  },
  // better-sqlite3 12 and older (@prisma/adapter-better-sqlite3 depends on 12) load the addon with
  // bindings('better_sqlite3.node') and keep it: when that finds none, the stand-in. bindings() takes the package to
  // look in from its caller's file on the stack, where this wrapper is now: it is given the caller's instead.
  'bindings/bindings.js': {
    for: 'bindings',
    wrap: (exports) =>
      typeof exports === 'function'
        ? Object.assign(function bindings(opts) {
            const o = typeof opts === 'string' ? { bindings: opts } : opts || {};
            try {
              if (!o.module_root) o.module_root = exports.getRoot(exports.getFileName(__filename));
              return exports.call(this, o);
            } catch (error) {
              if (o.bindings !== 'better_sqlite3.node' && o.bindings !== 'better_sqlite3') throw error;
              return betterSqlite3(error);
            }
          }, exports)
        : exports,
  },
  // Rollup 4 (Vite 7 and older, tsup) loads its parser and hashes from a native binding, and dist/native.js throws
  // on a platform there is none for, wasm32 included. @rollup/wasm-node is rollup built with the same Rust code
  // for WebAssembly, released with every version of rollup; its dist/native.js exports the same functions.
  'rollup/dist/native.js': {
    for: 'rollup',
    install: (version) => `@rollup/wasm-node@${version}`,
    file: 'dist/native.js',
    override: (version) => `"overrides": { "rollup": "npm:@rollup/wasm-node@${version}" }`,
  },
  // Under Yarn PnP, .pnp.cjs replaces Module._resolveFilename and does not search /usr/lib/node, so the PACKAGES
  // entry for lightningcss-linux-wasm32-* is skipped and lightningcss/node/index.js throws. wasm-node.cjs exports
  // the same full API (transform, bundle, Features, browserslistToTargets, composeVisitors).
  'lightningcss/node/index.js': {
    ...lightningcss,
    file: 'wasm-node.cjs',
  },
  // pnpm 12 ships native Rust executables (no linux-wasm32 build); @pnpm/wasm is the official WebAssembly build
  // published for every pnpm >= 12.9.1. Both npm installs (placeholder sh scripts) and Corepack enter bin/pnpm.mjs
  // (pnpx.mjs prepends "dlx" and imports it); pnpm 10/11 are pure JavaScript and have no native-binary.mjs.
  'pnpm/install.js': {
    for: 'pnpm',
    install: (version) => `@pnpm/wasm@${version}`,
    override: (version) => `"devDependencies": { "@pnpm/wasm": "${version}" }`,
    esm: (file) => (isPnpmNative(file) ? '' : null),
  },
  'pnpm/bin/pnpm.mjs': {
    for: 'pnpm',
    install: (version) => `@pnpm/wasm@${version}`,
    local: true,
    override: (version) => `"devDependencies": { "@pnpm/wasm": "${version}" }`,
    esm(file) {
      if (!isPnpmNative(file)) return null;
      const pkg = packageAt('pnpm', file);
      if (!pkg) return null;
      const dir = ensure(this.install(pkg.version), this, pkg.version, file);
      const entry = require('node:url').pathToFileURL(path.join(dir, 'dist', 'pnpm.mjs')).href;
      return `import ${JSON.stringify(entry)};\n`;
    },
  },
};

/** Whether `file` belongs to a native-binary pnpm release (pnpm 12+, which ships native-binary.mjs next to package.json). */
function isPnpmNative(file) {
  const pkg = packageAt('pnpm', file);
  return pkg !== null && fs.existsSync(path.join(pkg.dir, 'native-binary.mjs'));
}

/**
 * better-sqlite3's addon (initialize(), or setErrorConstructor() before 13, Database, Statement and Backup) in a box,
 * where its own failed to load with `error`: a new one over node:sqlite's DatabaseSync, which better-sqlite3's
 * JavaScript (lib/database.js, lib/methods) uses as it would the native one. Without node:sqlite (a runtime built
 * without its native library) this throws why, with what to use. What is and is not covered: docs/node-sqlite.md.
 */
function betterSqlite3(error) {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    const err = new Error('h5box: better-sqlite3 runs over node:sqlite in a box (its addon is machine code for a real CPU), ' +
      'and this Node.js runtime was built without node:sqlite (its native library). Use node-sqlite3-wasm (SQLite in ' +
      'WebAssembly, the database in a file) or sql.js (in memory).');
    throw Object.assign(err, { code: 'H5BOX_NO_WASM_BUILD', cause: error });
  }
  return betterSqlite3Addon(sqlite.DatabaseSync);
}

// SQLite's result codes as better-sqlite3 names them (src/util/constants.cpp), by number.
const SQLITE_CODES = new Map(
  ('0:OK,1:ERROR,2:INTERNAL,3:PERM,4:ABORT,5:BUSY,6:LOCKED,7:NOMEM,8:READONLY,9:INTERRUPT,10:IOERR,11:CORRUPT,' +
    '12:NOTFOUND,13:FULL,14:CANTOPEN,15:PROTOCOL,16:EMPTY,17:SCHEMA,18:TOOBIG,19:CONSTRAINT,20:MISMATCH,21:MISUSE,' +
    '22:NOLFS,23:AUTH,24:FORMAT,25:RANGE,26:NOTADB,27:NOTICE,28:WARNING,100:ROW,101:DONE,256:OK_LOAD_PERMANENTLY,' +
    '257:ERROR_MISSING_COLLSEQ,261:BUSY_RECOVERY,262:LOCKED_SHAREDCACHE,264:READONLY_RECOVERY,266:IOERR_READ,' +
    '267:CORRUPT_VTAB,270:CANTOPEN_NOTEMPDIR,275:CONSTRAINT_CHECK,279:AUTH_USER,283:NOTICE_RECOVER_WAL,' +
    '284:WARNING_AUTOINDEX,512:OK_SYMLINK,513:ERROR_RETRY,516:ABORT_ROLLBACK,517:BUSY_SNAPSHOT,518:LOCKED_VTAB,' +
    '520:READONLY_CANTLOCK,522:IOERR_SHORT_READ,523:CORRUPT_SEQUENCE,526:CANTOPEN_ISDIR,531:CONSTRAINT_COMMITHOOK,' +
    '539:NOTICE_RECOVER_ROLLBACK,769:ERROR_SNAPSHOT,776:READONLY_ROLLBACK,778:IOERR_WRITE,779:CORRUPT_INDEX,' +
    '782:CANTOPEN_FULLPATH,787:CONSTRAINT_FOREIGNKEY,795:NOTICE_RBU,1032:READONLY_DBMOVED,1034:IOERR_FSYNC,' +
    '1038:CANTOPEN_CONVPATH,1043:CONSTRAINT_FUNCTION,1288:READONLY_CANTINIT,1290:IOERR_DIR_FSYNC,' +
    '1294:CANTOPEN_DIRTYWAL,1299:CONSTRAINT_NOTNULL,1544:READONLY_DIRECTORY,1546:IOERR_TRUNCATE,1550:CANTOPEN_SYMLINK,' +
    '1555:CONSTRAINT_PRIMARYKEY,1802:IOERR_FSTAT,1811:CONSTRAINT_TRIGGER,2058:IOERR_UNLOCK,2067:CONSTRAINT_UNIQUE,' +
    '2314:IOERR_RDLOCK,2323:CONSTRAINT_VTAB,2570:IOERR_DELETE,2579:CONSTRAINT_ROWID,2826:IOERR_BLOCKED,' +
    '2835:CONSTRAINT_PINNED,3082:IOERR_NOMEM,3091:CONSTRAINT_DATATYPE,3338:IOERR_ACCESS,3594:IOERR_CHECKRESERVEDLOCK,' +
    '3850:IOERR_LOCK,4106:IOERR_CLOSE,4362:IOERR_DIR_CLOSE,4618:IOERR_SHMOPEN,4874:IOERR_SHMSIZE,5130:IOERR_SHMLOCK,' +
    '5386:IOERR_SHMMAP,5642:IOERR_SEEK,5898:IOERR_DELETE_NOENT,6154:IOERR_MMAP,6410:IOERR_GETTEMPPATH,' +
    '6666:IOERR_CONVPATH,6922:IOERR_VNODE,7178:IOERR_AUTH,7434:IOERR_BEGIN_ATOMIC,7690:IOERR_COMMIT_ATOMIC,' +
    '7946:IOERR_ROLLBACK_ATOMIC,8202:IOERR_DATA,8458:IOERR_CORRUPTFS,8714:IOERR_IN_PAGE')
    .split(',')
    .map((e) => [Number(e.slice(0, e.indexOf(':'))), `SQLITE_${e.slice(e.indexOf(':') + 1)}`]),
);

function betterSqlite3Addon(DatabaseSync) {
  // What node:sqlite does not expose (its binding's internals for this stand-in): parameter names, readonly, total changes.
  const INTERNALS = Symbol.for('h5box.sqlite.internals');
  const NOT_OPEN = 'The database connection is not open';
  const BUSY = 'This database connection is busy executing a query';
  const LOCKED = 'This statement is busy executing a query';
  const FLAT = 0;
  const PLUCK = 1;
  const EXPAND = 2;
  const RAW = 3;
  let SqliteError = Error;
  let recordFactory = (value) => ({ value, done: false });
  /** Set while db.prepare() or db.backup() makes an object: their constructors refuse to run otherwise. */
  let privileged = false;

  /** node:sqlite's error for a failure of SQLite, as better-sqlite3's SqliteError; any other error as it is. */
  const converted = (e) => {
    if (!e || e.code !== 'ERR_SQLITE_ERROR') return e;
    const n = e.errcode;
    return new SqliteError(e.message, n === undefined ? 'SQLITE_ERROR' : SQLITE_CODES.get(n) ?? `UNKNOWN_SQLITE_ERROR_${n}`);
  };
  const sqlite = (fn) => {
    try {
      return fn();
    } catch (e) {
      throw converted(e);
    }
  };
  const want = (ok, what) => {
    if (!ok) throw new TypeError(`Expected ${what}`);
  };
  /** A value from node:sqlite (BigInts and Uint8Arrays), as better-sqlite3 gives it. */
  const value = (v, safe) =>
    typeof v === 'bigint' ? (safe ? v : Number(v)) : v instanceof Uint8Array ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v;
  /** What a user function may return (Data::ResultValueFromJS). */
  const result = (name, v, prefix = 'User-defined function %s() returned') => {
    if (v === undefined || v === null || typeof v === 'number' || typeof v === 'string' || ArrayBuffer.isView(v)) return v;
    if (typeof v === 'bigint' && v >= -(2n ** 63n) && v < 2n ** 63n) return v;
    const what = prefix.replace('%s', name);
    if (typeof v === 'bigint') throw new RangeError(`${what} a bigint that was too big`);
    throw new TypeError(`${what} an invalid value`);
  };
  /** A value better-sqlite3 binds (Data::BindValueFromJS). */
  const bindable = (v) => {
    if (v === undefined || v === null || typeof v === 'number' || typeof v === 'string' || ArrayBuffer.isView(v)) return v;
    if (typeof v === 'bigint') {
      if (v >= -(2n ** 63n) && v < 2n ** 63n) return v;
      throw new RangeError('The bound string, buffer, or bigint is too big');
    }
    throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
  };
  const isPlainObject = (o) => {
    const proto = Object.getPrototypeOf(o);
    return proto === null || Object.getPrototypeOf(proto) === null;
  };
  /** A function with `length` (node:sqlite counts a function's arguments by it). */
  const withLength = (fn, length) => Object.defineProperty(fn, 'length', { value: Math.max(0, length) });
  /** The text after the first statement may only be white space, semicolons and comments (Statement::JS_new). */
  const onlyComments = (tail) => /^(?:[\s;]|\/\*(?:[^*]|\*(?!\/))*(?:\*\/|$)|--[^\n]*(?:\n|$))*$/.test(tail);

  class Database {
    #db;
    #safe = false;
    #unsafe = false;
    #busy = false;
    #iterators = 0;
    #open = true;
    #timeout;
    #configured = false;
    /** The verbose option: called with each statement's SQL (expanded) before it runs. */
    logger = null;
    /** Counts statements run, so that an aggregate knows its current run failed (Database#aggregate). */
    epoch = 0;
    constructor(filename, filenameGiven, anonymous, readonly, mustExist, timeout, logger, buffer, fd) {
      want(typeof filename === 'string', 'first argument to be a string');
      want(typeof filenameGiven === 'string', 'second argument to be a string');
      want(typeof anonymous === 'boolean', 'third argument to be a boolean');
      want(typeof readonly === 'boolean', 'fourth argument to be a boolean');
      want(typeof mustExist === 'boolean', 'fifth argument to be a boolean');
      want(Number.isInteger(timeout) && timeout === (timeout | 0), 'sixth argument to be a 32-bit signed integer');
      if (typeof fd === 'number') {
        throw new TypeError('h5box: opening a database from a file descriptor is not supported in a box (better-sqlite3 over node:sqlite)');
      }
      if (mustExist && !anonymous && !filename.startsWith('file:') && !fs.existsSync(filename)) {
        throw new SqliteError('unable to open database file', 'SQLITE_CANTOPEN');
      }
      const deserialize = Buffer.isBuffer(buffer);
      // better-sqlite3's build: foreign keys on, no double-quoted strings, the defensive flag (and a 16 MB page cache:
      // configure()).
      this.#timeout = timeout;
      this.#db = sqlite(
        () =>
          new DatabaseSync(deserialize ? ':memory:' : filename, {
            readOnly: readonly && !deserialize,
            timeout,
            readBigInts: true,
            enableForeignKeyConstraints: true,
          }),
      );
      if (deserialize && buffer.length > 0) sqlite(() => this.#db.deserialize(buffer));
      if (deserialize && readonly) sqlite(() => this.#db.exec('PRAGMA query_only=1'));
      if (typeof logger === 'function') this.logger = logger;
      Object.defineProperty(this, 'memory', { value: anonymous, enumerable: true });
      Object.defineProperty(this, 'readonly', { value: readonly, enumerable: true });
      Object.defineProperty(this, 'name', { value: filenameGiven, enumerable: true });
    }
    get open() {
      return this.#open;
    }
    get inTransaction() {
      return this.#open && this.#db.isTransaction;
    }
    /** The checks of better-sqlite3's macros (REQUIRE_DATABASE_OPEN, _NOT_BUSY, _NO_ITERATORS). */
    check({ open = true, busy = true, iterators = false } = {}) {
      if (open && !this.#open) throw new TypeError(NOT_OPEN);
      if (busy && this.#busy) throw new TypeError(BUSY);
      if (iterators && this.#iterators && !(iterators === 'unless unsafe' && this.#unsafe)) throw new TypeError(BUSY);
    }
    /** Runs `fn` as better-sqlite3 runs a query: the connection busy, node:sqlite's errors as SqliteError. */
    run(fn) {
      this.epoch++;
      this.#busy = true;
      try {
        return sqlite(fn);
      } finally {
        this.#busy = false;
      }
    }
    /**
     * better-sqlite3's page cache (SQLITE_DEFAULT_CACHE_SIZE=-16000), set before the first statement. The pragma
     * reads the schema, so it runs without waiting for a lock and is tried again while the database is locked.
     */
    configure() {
      if (this.#configured) return;
      const db = this.#db;
      try {
        db.exec('PRAGMA busy_timeout=0');
        db.exec('PRAGMA cache_size=-16000');
        this.#configured = true;
      } catch {
        // Locked: next time.
      } finally {
        db.exec(`PRAGMA busy_timeout=${this.#timeout}`);
      }
    }
    iterators(n) {
      this.#iterators += n;
      return this.#iterators;
    }
    get node() {
      return this.#db;
    }
    get safeIntegers() {
      return this.#safe;
    }
    prepare(source, database, pragmaMode, explainMode = false) {
      want(typeof source === 'string', 'first argument to be a string');
      want(typeof database === 'object' && database !== null, 'second argument to be an object');
      want(typeof pragmaMode === 'boolean', 'third argument to be a boolean');
      want(typeof explainMode === 'boolean', 'fourth argument to be a boolean');
      privileged = true;
      try {
        return new Statement(this, source, database, pragmaMode, explainMode);
      } finally {
        privileged = false;
      }
    }
    exec(source) {
      want(typeof source === 'string', 'first argument to be a string');
      this.check({ iterators: 'unless unsafe' });
      this.configure();
      if (!this.logger) return void this.run(() => this.#db.exec(source));
      // Logged, statement by statement, each before it runs (Database::JS_exec).
      for (let rest = source; !onlyComments(rest); ) {
        const stmt = sqlite(() => this.#db.prepare(rest));
        rest = rest.slice(stmt.sourceSQL.length);
        this.logger.call(undefined, stmt.expandedSQL);
        this.run(() => stmt.all());
        stmt.close();
      }
    }
    backup(database, attachedName, destFile, unlink) {
      want(typeof database === 'object' && database !== null, 'first argument to be an object');
      want(typeof attachedName === 'string', 'second argument to be a string');
      want(typeof destFile === 'string', 'third argument to be a string');
      want(typeof unlink === 'boolean', 'fourth argument to be a boolean');
      privileged = true;
      try {
        return new Backup(this, attachedName, destFile, unlink);
      } finally {
        privileged = false;
      }
    }
    serialize(attachedName) {
      want(typeof attachedName === 'string', 'first argument to be a string');
      this.check({ iterators: true });
      const bytes = sqlite(() => this.#db.serialize(attachedName));
      return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }
    function(fn, name, argc, safeInts, deterministic, directOnly) {
      want(typeof fn === 'function', 'first argument to be a function');
      want(typeof name === 'string', 'second argument to be a string');
      this.check({ iterators: true });
      const safe = safeInts < 2 ? Boolean(safeInts) : this.#safe;
      const call = withLength(function (...args) {
        for (let i = 0; i < args.length; i++) args[i] = value(args[i], safe);
        return result(name, fn.apply(undefined, args));
      }, argc);
      sqlite(() => this.#db.function(name, { useBigIntArguments: true, varargs: argc < 0, deterministic, directOnly }, call));
    }
    aggregate(start, step, inverse, resultFn, name, argc, safeInts, deterministic, directOnly) {
      want(typeof step === 'function', 'second argument to be a function');
      want(typeof name === 'string', 'fifth argument to be a string');
      this.check({ iterators: true });
      const safe = safeInts < 2 ? Boolean(safeInts) : this.#safe;
      // Once start, step or inverse threw, better-sqlite3 calls nothing more of the aggregate in that run
      // (CustomAggregate::PropagateJSError drops the accumulator).
      let failed = -1;
      const guard = (f) =>
        function (...args) {
          if (failed === db.epoch) return null;
          try {
            return f.apply(undefined, args);
          } catch (e) {
            failed = db.epoch;
            throw e;
          }
        };
      const db = this;
      // A step that returns undefined keeps the accumulator (CustomAggregate::xStepBase).
      const stepping = (f) =>
        withLength(
          guard((acc, ...args) => {
            for (let i = 0; i < args.length; i++) args[i] = value(args[i], safe);
            const r = f.call(undefined, acc, ...args);
            return r === undefined ? acc : r;
          }),
          argc + 1,
        );
      const options = {
        // node:sqlite takes no undefined start: a function gives it.
        start: typeof start === 'function' ? guard(start) : start === undefined ? () => undefined : start,
        step: stepping(step),
        result: guard((acc) => result(name, typeof resultFn === 'function' ? resultFn.call(undefined, acc) : acc)),
        useBigIntArguments: true,
        varargs: argc < 0,
        directOnly,
      };
      if (typeof inverse === 'function') options.inverse = stepping(inverse);
      sqlite(() => this.#db.aggregate(name, options));
    }
    table(factory, name, eponymous) {
      want(typeof factory === 'function', 'first argument to be a function');
      want(typeof name === 'string', 'second argument to be a string');
      this.check({ iterators: true });
      if (!eponymous) {
        throw new TypeError(
          `h5box: virtual table module "${name}" takes arguments (CREATE VIRTUAL TABLE ... USING ${name}(...)), which ` +
            'better-sqlite3 over node:sqlite does not support in a box; a table definition object (an eponymous module) works',
        );
      }
      // lib/methods/table.js: [its CREATE TABLE (hidden parameters, then columns, quoted), a generator of
      // [...parameters, ...columns], parameters, safeIntegers, directOnly].
      const [sql, rows, parameters, safeInts, directOnly] = factory();
      const safe = safeInts < 2 ? Boolean(safeInts) : this.#safe;
      const columns = [...sql.matchAll(/"((?:[^"]|"")*)"( HIDDEN)?/g)].map((m) => ({
        name: m[1].replaceAll('""', '"'),
        type: 'ANY',
        hidden: Boolean(m[2]),
      }));
      const n = parameters.length;
      sqlite(() =>
        this.#db.createModule(name, {
          columns,
          directOnly,
          useBigIntArguments: true,
          // A parameter left out is undefined; one that is NULL means no rows, without a call (CustomTable::xFilter).
          [INTERNALS]: 'omittedUndefined',
          *rows(...args) {
            if (args.includes(null)) return;
            for (const row of rows(...args.map((a) => value(a, safe)))) {
              const values = row.slice(n);
              for (const v of values) result(name, v, 'Virtual table module "%s" yielded');
              yield values;
            }
          },
        }),
      );
    }
    loadExtension(filename) {
      want(typeof filename === 'string', 'first argument to be a string');
      this.check({ iterators: true });
      throw new SqliteError('h5box: SQLite extensions are machine code, which a box cannot load', 'SQLITE_ERROR');
    }
    close() {
      if (!this.#open) return;
      this.check({ iterators: true });
      this.#open = false;
      this.#db.close();
    }
    defaultSafeIntegers(toggle) {
      if (arguments.length === 0) this.#safe = true;
      else {
        want(typeof toggle === 'boolean', 'first argument to be a boolean');
        this.#safe = toggle;
      }
    }
    unsafeMode(toggle) {
      this.check({ busy: false });
      if (arguments.length === 0) this.#unsafe = true;
      else {
        want(typeof toggle === 'boolean', 'first argument to be a boolean');
        this.#unsafe = toggle;
      }
      sqlite(() => this.#db.enableDefensive(!this.#unsafe));
    }
  }

  class Statement {
    #db;
    #stmt;
    #mode = FLAT;
    #arrays = false;
    #safe;
    #bound;
    #boundArgs = [];
    #locked = false;
    #named = [];
    #anonymous = 0;
    constructor(db, source, database, pragmaMode, explainMode) {
      if (!privileged) throw new TypeError('Statements can only be constructed by the db.prepare() method');
      db.check();
      if (pragmaMode) db.check({ iterators: 'unless unsafe' });
      db.configure();
      let stmt;
      try {
        stmt = db.node.prepare(source, { persistent: !(pragmaMode || explainMode) });
      } catch (e) {
        if (e.code === 'ERR_INVALID_ARG_VALUE') throw new RangeError('The supplied SQL string contains no statements');
        throw converted(e);
      }
      if (!onlyComments(source.slice(stmt.sourceSQL.length))) {
        stmt.close();
        throw new RangeError('The supplied SQL string contains more than one statement');
      }
      const { readonly, parameters } = stmt[INTERNALS]();
      for (const p of parameters) {
        if (p === null) this.#anonymous++;
        else this.#named.push([p.slice(1), p]);
      }
      this.#db = db;
      this.#stmt = stmt;
      this.#safe = db.safeIntegers;
      this.#bound = explainMode;
      for (const [key, v] of [
        ['reader', stmt.columns().length >= 1 || pragmaMode],
        ['readonly', readonly],
        ['source', source],
        ['database', database],
      ]) {
        Object.defineProperty(this, key, { value: v, enumerable: true });
      }
    }
    get busy() {
      return this.#locked;
    }
    /** Binder::Bind: the arguments as node:sqlite's (an object of named parameters by full name, then the anonymous ones). */
    #bind(args) {
      let count = 0;
      let named = null;
      const anonymous = [];
      const add = (v) => {
        anonymous.push(bindable(v));
        if (anonymous.length > this.#anonymous) throw new RangeError('Too many parameter values were provided');
        count++;
      };
      for (const arg of args) {
        if (Array.isArray(arg)) {
          for (let i = 0; i < arg.length; i++) add(arg[i]);
        } else if (typeof arg === 'object' && arg !== null && !Buffer.isBuffer(arg) && isPlainObject(arg)) {
          if (named) throw new TypeError('You cannot specify named parameters in two different objects');
          named = {};
          for (const [bare, full] of this.#named) {
            if (!Object.prototype.hasOwnProperty.call(arg, bare)) throw new RangeError(`Missing named parameter "${bare}"`);
            named[full] = bindable(arg[bare]);
            count++;
          }
        } else if (typeof arg === 'object' && arg !== null && !Buffer.isBuffer(arg) && this.#named.length) {
          throw new TypeError('Named parameters can only be passed within plain objects');
        } else add(arg);
      }
      const total = this.#anonymous + this.#named.length;
      if (count < total) {
        if (!named && this.#named.length) throw new TypeError('Missing named parameters');
        throw new RangeError('Too few parameter values were provided');
      }
      if (count > total) throw new RangeError('Too many parameter values were provided');
      return named ? [named, ...anonymous] : anonymous;
    }
    /** STATEMENT_START: the checks, then the parameters to run with. */
    #start(args, { data = true, mutates = false } = {}) {
      if (data && !this.reader) throw new TypeError('This statement does not return data. Use run() instead');
      this.#db.check();
      if (this.#locked) throw new TypeError(LOCKED);
      if (mutates) this.#db.check({ iterators: 'unless unsafe' });
      if (this.#bound) {
        if (args.length > 0) throw new TypeError('This statement already has bound parameters');
        return this.#boundArgs;
      }
      return this.#bind(args);
    }
    /** The verbose option: the statement's SQL with its parameters, before it runs (bound: `iterate` binds). */
    #log(params) {
      const logger = this.#db.logger;
      if (!logger) return;
      if (params) sqlite(() => this.#stmt.iterate(...params).return());
      logger.call(undefined, this.#stmt.expandedSQL);
    }
    #arraysFor(mode) {
      const arrays = mode !== FLAT;
      if (arrays !== this.#arrays) this.#stmt.setReturnArrays((this.#arrays = arrays));
    }
    /** A row from node:sqlite (an object without prototype, or an array), as Data::GetRowJS makes it. */
    #row(r, mode, safe, tables) {
      if (mode === FLAT) {
        const row = {};
        for (const k in r) row[k] = value(r[k], safe);
        return row;
      }
      if (mode === PLUCK) return value(r[0], safe);
      if (mode === RAW) return r.map((v) => value(v, safe));
      const row = {};
      for (let i = 0; i < r.length; i++) {
        const [table, name] = tables[i];
        (row[table] ??= {})[name] = value(r[i], safe);
      }
      return row;
    }
    #tables(mode) {
      return mode === EXPAND ? this.#stmt.columns().map((c) => [c.table ?? '$', c.name]) : null;
    }
    run(...args) {
      const params = this.#start(args, { data: false, mutates: true });
      const db = this.#db;
      this.#log(params);
      return db.run(() => {
        const before = db.node[INTERNALS]('totalChanges');
        const r = this.#stmt.run(...params);
        const changes = db.node[INTERNALS]('totalChanges') === before ? 0 : Number(r.changes);
        return { changes, lastInsertRowid: this.#safe ? r.lastInsertRowid : Number(r.lastInsertRowid) };
      });
    }
    get(...args) {
      const params = this.#start(args);
      const mode = this.#mode;
      const safe = this.#safe;
      this.#arraysFor(mode);
      this.#log(params);
      return this.#db.run(() => {
        const r = this.#stmt.get(...params);
        return r === undefined ? undefined : this.#row(r, mode, safe, this.#tables(mode));
      });
    }
    all(...args) {
      const params = this.#start(args);
      const mode = this.#mode;
      const safe = this.#safe;
      this.#arraysFor(mode);
      this.#log(params);
      return this.#db.run(() => {
        const rows = this.#stmt.all(...params);
        const tables = this.#tables(mode);
        for (let i = 0; i < rows.length; i++) rows[i] = this.#row(rows[i], mode, safe, tables);
        return rows;
      });
    }
    iterate(...args) {
      const params = this.#start(args);
      const db = this.#db;
      if (db.iterators(0) === 0xffff) throw new RangeError('Too many active database iterators');
      const mode = this.#mode;
      const safe = this.#safe;
      this.#arraysFor(mode);
      const it = db.run(() => this.#stmt.iterate(...params));
      const tables = this.#tables(mode);
      this.#locked = true;
      db.iterators(1);
      let alive = true;
      // An iterator logs its statement when it first runs it (StatementIterator::Next).
      let logged = false;
      const end = () => {
        alive = false;
        this.#locked = false;
        db.iterators(-1);
      };
      const statement = this;
      return Object.defineProperty(
        {
          next() {
            db.check({ open: false });
            if (!alive) return { value: undefined, done: true };
            if (!logged) {
              logged = true;
              try {
                statement.#log(null);
              } catch (e) {
                it.return();
                end();
                throw e;
              }
            }
            let r;
            try {
              r = db.run(() => it.next());
            } catch (e) {
              end();
              throw e;
            }
            if (r.done) {
              end();
              return { value: undefined, done: true };
            }
            return recordFactory(statement.#row(r.value, mode, safe, tables));
          },
          return() {
            if (alive) {
              db.check({ open: false });
              it.return();
              end();
            }
            return { value: undefined, done: true };
          },
          [Symbol.iterator]() {
            return this;
          },
        },
        'statement',
        { value: this, enumerable: true },
      );
    }
    bind(...args) {
      if (this.#bound) throw new TypeError('The bind() method can only be invoked once per statement object');
      this.#db.check();
      if (this.#locked) throw new TypeError(LOCKED);
      // Bound now, as better-sqlite3 binds (copies of buffers); bound in SQLite too, for toString().
      this.#boundArgs = this.#bind(args).map((v) => (ArrayBuffer.isView(v) ? Buffer.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) : v));
      for (const v of this.#boundArgs) {
        if (v && typeof v === 'object' && !ArrayBuffer.isView(v)) {
          for (const k of Object.keys(v)) if (ArrayBuffer.isView(v[k])) v[k] = Buffer.from(new Uint8Array(v[k].buffer, v[k].byteOffset, v[k].byteLength));
        }
      }
      sqlite(() => this.#stmt.iterate(...this.#boundArgs).return());
      this.#bound = true;
      return this;
    }
    #toggle(name, mode, args) {
      if (!this.reader) throw new TypeError(`The ${name}() method is only for statements that return data`);
      this.#db.check({ open: false });
      if (this.#locked) throw new TypeError(LOCKED);
      let use = true;
      if (args.length !== 0) {
        want(typeof args[0] === 'boolean', 'first argument to be a boolean');
        use = args[0];
      }
      this.#mode = use ? mode : this.#mode === mode ? FLAT : this.#mode;
      return this;
    }
    pluck(...args) {
      return this.#toggle('pluck', PLUCK, args);
    }
    expand(...args) {
      return this.#toggle('expand', EXPAND, args);
    }
    raw(...args) {
      return this.#toggle('raw', RAW, args);
    }
    safeIntegers(toggle) {
      this.#db.check({ open: false });
      if (this.#locked) throw new TypeError(LOCKED);
      if (arguments.length === 0) this.#safe = true;
      else {
        want(typeof toggle === 'boolean', 'first argument to be a boolean');
        this.#safe = toggle;
      }
      return this;
    }
    columns() {
      if (!this.reader) throw new TypeError('The columns() method is only for statements that return data');
      this.#db.check();
      return sqlite(() => this.#stmt.columns()).map((c) => ({ name: c.name, column: c.column, table: c.table, database: c.database, type: c.type }));
    }
    toString() {
      if (this.#bound && this.#db.open) {
        try {
          return this.#stmt.expandedSQL;
        } catch {
          // A finalized statement: its source.
        }
      }
      return this.source;
    }
  }

  /** A backup, step by step (Backup::JS_transfer), with SQLite's backup API through the binding's internals. */
  class Backup {
    #db;
    #handle;
    #file;
    #unlink;
    constructor(db, attached, file, unlink) {
      if (!privileged) throw new TypeError('Disabled constructor');
      db.check();
      this.#db = db;
      this.#handle = sqlite(() => db.node[INTERNALS]('backup', file, attached));
      this.#file = file;
      this.#unlink = unlink;
    }
    transfer(pages) {
      want(Number.isInteger(pages) && pages === (pages | 0), 'first argument to be a 32-bit signed integer');
      this.#db.check();
      const { status, errstr, totalPages, remainingPages } = this.#handle.step(pages);
      if (errstr !== null) throw new SqliteError(errstr, SQLITE_CODES.get(status) ?? `UNKNOWN_SQLITE_ERROR_${status}`);
      if (status === 101) this.#unlink = false;
      return { totalPages, remainingPages };
    }
    close() {
      if (!this.#handle) return;
      this.#handle.close();
      this.#handle = null;
      if (this.#unlink) fs.rmSync(this.#file, { force: true });
    }
  }

  return {
    Database,
    Statement,
    Backup,
    isInitialized: false,
    initialize(errorClass, arrayFactory, arrayAppender, rowFactory, record) {
      SqliteError = errorClass;
      recordFactory = record;
    },
    setErrorConstructor(errorClass) {
      SqliteError = errorClass;
    },
  };
}

// What to use instead of native packages that publish no WebAssembly build, by package (see the header).
const ALTERNATIVES = {
  'better-sqlite3': 'node:sqlite, or better-sqlite3 without the addon: a box runs its JavaScript over node:sqlite',
  sqlite3: 'better-sqlite3 (in a box over node:sqlite) or node:sqlite itself, both synchronous',
  bcrypt: 'bcryptjs (the same hashes in JavaScript) or @node-rs/bcrypt (a WebAssembly build in a box)',
  argon2: '@node-rs/argon2 (a WebAssembly build in a box) or hash-wasm',
  canvas: 'no WebAssembly build of node-canvas exists; canvaskit-wasm is Skia in WebAssembly (another API)',
  'node-sass': 'sass (Dart Sass in JavaScript, which node-sass itself recommends; Vite and webpack take it as is)',
  'sodium-native': 'libsodium-wrappers (libsodium in WebAssembly)',
  'tree-sitter': 'web-tree-sitter (tree-sitter in WebAssembly)',
  'onnxruntime-node': 'onnxruntime-web (ONNX Runtime in WebAssembly)',
  '@resvg/resvg-js': '@resvg/resvg-wasm (the same renderer in WebAssembly)',
  bufferutil: 'nothing: ws works without it (it is an optional speed-up)',
  'utf-8-validate': 'nothing: ws works without it (it is an optional speed-up)',
  'msgpackr-extract': 'nothing: msgpackr works without it (it is an optional speed-up)',
  'cpu-features': 'nothing: ssh2 works without it (it is optional)',
  re2: 'RegExp (or re2-wasm, RE2 in WebAssembly)',
};

/** What to use instead of native package `name`, as a sentence. */
function advice(name) {
  const instead = name && ALTERNATIVES[name];
  return `${instead ? `Instead of ${name}, use ${instead}. ` : ''}A package may publish a WebAssembly build under another name ` +
    '(napi-rs packages: <name>-wasm32-wasi), or have a JavaScript alternative; see "Native addons" in h5box\'s docs (docs/node-addons.md).';
}

const EXECUTABLES = {
  // esbuild's install script and JavaScript API run the native executable for the platform, and throw on one they do
  // not know (linux wasm32 included) unless ESBUILD_BINARY_PATH names the executable. esbuild-wasm is the same Go
  // code for WebAssembly, released with every version of esbuild; its bin/esbuild takes the same arguments.
  esbuild: {
    for: 'esbuild',
    env: 'ESBUILD_BINARY_PATH',
    install: (version) => `esbuild-wasm@${version}`,
    // The JavaScript API runs the executable as `esbuild --service=<its version>` and wants that version; else
    // (the command line) the esbuild installed where it runs.
    versionFrom: (args) => args.find((a) => a.startsWith('--service='))?.slice('--service='.length),
    commands: { esbuild: 'bin/esbuild' },
    override: (version) => `"overrides": { "esbuild": "npm:esbuild-wasm@${version}" }`,
  },
};

/** The version of package `name` that `from` (a file) belongs to or sits under, or null. */
function versionOf(name, from) {
  return packageAt(name, from)?.version ?? null;
}

/** Package `name` that `from` (a file) belongs to or sits under: { dir, version }, or null. */
function packageAt(name, from) {
  for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
    for (const pkgDir of [dir, path.join(dir, 'node_modules', name)]) {
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
        if (pkg.name === name && typeof pkg.version === 'string') return { dir: pkgDir, version: pkg.version };
      } catch {}
    }
    if (dir === path.dirname(dir)) return null;
  }
}

function cacheRoot() {
  const base = process.env.XDG_CACHE_HOME || path.join(process.env.HOME || require('node:os').homedir(), '.cache');
  return path.join(base, 'h5box', 'standins');
}

const WHY = 'publishes no build for linux-wasm32 (this box)';

/**
 * The directory of the installed package `spec` (name@range), installing it
 * with the box's npm first if it is not in the cache yet. An entry with `local`
 * first takes the package of exactly that version in a node_modules above
 * `from` (a file).
 */
function ensure(spec, entry, version, from) {
  const pkgName = spec.slice(0, spec.lastIndexOf('@'));
  const local = entry.local && from ? packageAt(pkgName, from) : null;
  if (local && local.version === version) return local.dir;
  const root = path.join(cacheRoot(), spec);
  const dir = path.join(root, 'node_modules', pkgName);
  if (fs.existsSync(path.join(dir, 'package.json'))) return dir;

  const cli = path.resolve(process.execPath, '../../lib/node_modules/npm/bin/npm-cli.js');
  const home = root.replace(process.env.HOME || '\0', '~');
  const role = entry.role ?? 'in its place';
  process.stderr.write(`h5box: ${entry.for} ${entry.why ?? WHY}; installing ${spec} ${role} into ${home} (once)\n`);
  fs.mkdirSync(path.dirname(root), { recursive: true });
  const tmp = fs.mkdtempSync(path.join(path.dirname(root), '.install-'));
  // --global=false: an npm install -g that runs a stand-in (esbuild's install script) passes its settings on.
  // Drop NODE_OPTIONS: Yarn PnP's --require/--import hooks (or a caller's flags) belong to the project, not npm.
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const args = [cli, 'install', spec, '--prefix', tmp, '--global=false', '--no-save', '--no-package-lock', '--no-audit',
    '--no-fund', '--ignore-scripts', '--prefer-offline', '--loglevel=error'];
  const r = require('node:child_process').spawnSync(process.execPath, args, { cwd: tmp, env, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8' });
  if (r.status !== 0 || !fs.existsSync(path.join(tmp, 'node_modules', pkgName, 'package.json'))) {
    fs.rmSync(tmp, { recursive: true, force: true });
    const why = r.error ? `npm did not run: ${r.error.message}${fs.existsSync(cli) ? '' : ` (${cli})`}` : npmFailure(spec, r);
    const err = new Error(
      `${entry.for}${version ? ` ${version}` : ''} ${entry.why ?? WHY}, so h5box installs ${spec} ${role} ` +
        `when it is first needed, and that failed: ${why}.\n` +
        `To install it ahead of time, run this while the registry can be reached:\n  npm install ${spec} --prefix ${home}\n` +
        `or do without the stand-in: add\n  ${entry.override(version)}\nto package.json, remove node_modules and ` +
        'package-lock.json, and run npm install.',
    );
    err.code = 'H5BOX_STANDIN_UNAVAILABLE';
    throw err;
  }
  try {
    fs.renameSync(tmp, root);
  } catch (e) {
    // Another process installed it first.
    fs.rmSync(tmp, { recursive: true, force: true });
    if (!fs.existsSync(path.join(dir, 'package.json'))) throw e;
  }
  return dir;
}

/** Why an npm install of `spec` failed, in a sentence: the kind of failure, then npm's own first line and its log. */
function npmFailure(spec, r) {
  const lines = String(r.stderr ?? '').split('\n').map((l) => l.replace(/^npm (?:error|ERR!) ?/, '').trim());
  const code = lines.find((l) => l.startsWith('code '))?.slice(5);
  const detail = lines.find((l) => l && !/^(code|syscall|errno) /.test(l) && !/^(?:404|A complete log)\s*$/.test(l) && !l.startsWith('A complete log'));
  const log = lines.find((l) => l.startsWith('A complete log'))?.replace(/^.*: /, '');
  const registry = process.env.npm_config_registry || 'https://registry.npmjs.org/';
  const kind = /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTCACHED)$/.test(code ?? '')
    ? `the npm registry (${registry}) could not be reached`
    : code === 'E404' ? `the npm registry (${registry}) has no ${spec}` : `npm exited with status ${r.status}`;
  return `${kind}${code || detail ? ` (npm: ${[code, detail].filter(Boolean).join(': ')})` : ''}${log ? `; npm's log: ${log}` : ''}`;
}

function entryFor(name) {
  const entry = PACKAGES[name] ?? FILES[name] ?? EXECUTABLES[name];
  if (!entry) throw new Error(`h5box: no stand-in named ${name}`);
  return entry;
}

/** What require(name) returns: called by the stand-in package's index.js with its module. */
function binding(name, module) {
  const entry = entryFor(name);
  if (entry.missing) {
    const err = new Error(`h5box: ${entry.missing}.`);
    err.code = 'H5BOX_NO_WASM_BUILD';
    throw err;
  }
  const from = module.parent?.filename ?? path.join(process.cwd(), 'package.json');
  const version = versionOf(entry.for, from);
  if (!version) throw new Error(`h5box: ${name} stands in for ${entry.for}, which is not installed where ${from} is`);
  let dir;
  try {
    dir = ensure(entry.install(version), entry, version, from);
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE' || !entry.exports) throw err;
    return Object.fromEntries(entry.exports.map((fn) => [fn, () => { throw err; }]));
  }
  if (!entry.exports) return require(dir);
  const mod = entry.binding(dir);
  return Object.fromEntries(entry.exports.map((fn) => [fn, mod[fn]]));
}

/**
 * Called by the runtime before file `name` (see FILES) runs, with its module: one that only explains stops the
 * process here; one that stands in `instead` of the file gives the module its exports and returns true (the file
 * does not run).
 */
function enter(name, module) {
  const entry = entryFor(name);
  if (entry.explain) {
    process.stderr.write(entry.explain());
    process.exit(1);
  }
  if (!entry.instead) return false;
  const version = versionOf(entry.for, module.filename);
  module.exports = entry.instead(ensure(entry.install(version), entry, version, module.filename));
  return true;
}

/** The exports of file `name` (see FILES), which loaded: its own, or what the entry's wrap() makes of them. */
function wrap(name, module) {
  const entry = entryFor(name);
  return entry.wrap ? entry.wrap(module.exports, module) : module.exports;
}

/** The exports of file `name` (see FILES), whose module threw `error` as it loaded: called by the runtime. */
function file(name, module, error) {
  const entry = entryFor(name);
  const version = versionOf(entry.for, module.filename);
  if (!version) throw error;
  try {
    const dir = ensure(entry.install(version), entry, version, module.filename);
    return typeof entry.file === 'function' ? entry.file(dir) : require(path.join(dir, entry.file));
  } catch (err) {
    if (err.code === 'H5BOX_STANDIN_UNAVAILABLE') err.cause = error;
    throw err;
  }
}

/**
 * The version of package `name` that the script our parent runs belongs to (esbuild's bin/esbuild execs the
 * stand-in, wherever that esbuild is installed: globally, in npx's cache), or null.
 */
function parentsVersion(name) {
  let args = [];
  try {
    args = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0').slice(1);
  } catch {}
  for (const arg of args) {
    let dir;
    try {
      // Through links (/usr/bin/esbuild, node_modules/.bin/esbuild); a relative path is the parent's, whose
      // working directory we have.
      dir = path.dirname(fs.realpathSync(arg));
    } catch {
      continue;
    }
    for (; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      const json = path.join(dir, 'package.json');
      if (!fs.existsSync(json)) continue;
      try {
        const pkg = JSON.parse(fs.readFileSync(json, 'utf8'));
        if (pkg.name === name && typeof pkg.version === 'string') return pkg.version;
      } catch {}
      break;
    }
  }
  return null;
}

/** Runs command `command` in place of the missing executable (the stand-in package's lib/<command>, or bin/<name>). */
function run(name, command) {
  const entry = entryFor(name);
  const version = entry.versionFrom?.(process.argv.slice(2)) ?? parentsVersion(entry.for) ?? versionOf(entry.for, path.join(process.cwd(), 'package.json'));
  let dir;
  try {
    // An entry that says where its version comes from installs that version (tsc's does not need one).
    if (!version && entry.versionFrom) {
      const err = new Error(`h5box cannot tell which version of ${entry.for} to stand in for: no ${entry.for} package runs this, and none is installed in ${process.cwd()} or above`);
      throw Object.assign(err, { code: 'H5BOX_STANDIN_UNAVAILABLE' });
    }
    dir = ensure(entry.install(version), entry, version);
  } catch (err) {
    if (err.code !== 'H5BOX_STANDIN_UNAVAILABLE') throw err;
    process.stderr.write(`${command}: ${err.message}\n`);
    process.exit(1);
  }
  const script = path.join(dir, entry.commands[command]);
  process.argv = [process.argv[0], script, ...process.argv.slice(2)];
  // The stdio streams first: esbuild-wasm's bin/esbuild sends fs.writeSync to fd 1 and 2 through them, and a stream
  // made after that for a file (output redirected, or a box's stdio) writes with that fs.writeSync, endlessly, as in Node.
  void process.stdout, process.stderr;
  require(script);
}

/** Replacement ES module source for file `name` (see FILES), or null to run the file as it is. */
function esm(name, filename) {
  const entry = entryFor(name);
  return entry.esm ? entry.esm(filename) : null;
}

module.exports = { PACKAGES, FILES, EXECUTABLES, ALTERNATIVES, advice, binding, enter, esm, file, run, wrap };
