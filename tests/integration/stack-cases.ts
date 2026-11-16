// Stack trace cases for the Node.js runtime, in every engine: V8 (Node.js
// hosts, Chromium) has the API natively, SpiderMonkey and JavaScriptCore
// through src/nodejs/stack.ts. Run by tests/integration/nodejs-stack.test.ts
// and tests/e2e/steps/57-node-stack.mjs in a box booted from the demo's image
// (agent-base is npm's own copy).
//
// What differs is told by behaviour, not by engine: in JavaScriptCore,
// frames of a program's code have no file (stack.ts compiles it from strings:
// loading each module from a URL would cost every require a round trip
// through the page's main thread). FILES_CASE says which; there, errors
// print without the source line and with "<anonymous>" for the location,
// and what needs the caller's file goes without it.

/** The scripts, by path in the box. */
export const STACK_FILES: Record<string, string> = {
  '/tmp/st/files.js': "console.log(new Error().stack.includes('/tmp/st/files.js'));\n",
  '/tmp/st/throw.js': "function thrower() {\n  throw new RangeError('boom');\n}\nthrower();\n",
  '/tmp/st/null.js': 'let o = null;\nfunction read() {\n  return o.x;\n}\nread();\n',
  '/tmp/st/log.js': "try { null.x; } catch (e) { console.log(e); }\ntry { require('fs').readFileSync(); } catch (e) { console.log(e); }\n",
  '/tmp/st/capture.js': [
    'function outer() { return [inner()][0]; }',
    'function inner() {',
    "  const o = { name: 'Custom', message: 'hi' };",
    '  Error.captureStackTrace(o, inner);',
    '  return o.stack;',
    '}',
    "const lines = outer().split('\\n');",
    'console.log(lines[0]);',
    "console.log(lines[1].replace(/:\\d+:\\d+\\)$/, ')'));",
    'const prev = Error.prepareStackTrace;',
    'Error.prepareStackTrace = (err, sites) => sites;',
    "const sites = (function named() { return new Error('x').stack; })();",
    'Error.prepareStackTrace = prev;',
    "console.log(Array.isArray(sites), sites[0].getFunctionName(), String(sites[0]).startsWith('named ('));",
    // V8 has no getFileName() for code compiled by eval (the runtime's CommonJS modules): the sourceURL names it.
    'console.log(sites[0].getScriptNameOrSourceURL());',
    "function deep(n) { return n ? [deep(n - 1)][0] : new Error('d').stack; }",
    "console.log(Error.stackTraceLimit, deep(20).split('\\n').length - 1);",
    'Error.stackTraceLimit = 3;',
    "console.log(deep(20).split('\\n').length - 1);",
    '',
  ].join('\n'),
  // agent-base tells an https request from an http one by "node:https:" in the stack (npm's HTTPS agent).
  '/tmp/st/agent.js': [
    "const { Agent } = require('/usr/lib/node_modules/npm/node_modules/agent-base');",
    'const seen = [];',
    'class Probe extends Agent {',
    '  get protocol() { const p = super.protocol; seen.push(p); return p; }',
    '  set protocol(v) { super.protocol = v; }',
    '  connect() { return new Promise(() => {}); }',
    '}',
    'const result = {};',
    "for (const name of ['https', 'http']) {",
    '  seen.length = 0;',
    '  try {',
    "    const req = require(name).request({ host: '127.0.0.1', port: 9, agent: new Probe() });",
    "    req.on('error', () => {});",
    '    req.destroy();',
    '    result[name] = [...new Set(seen)].join();',
    '  } catch (e) {',
    '    result[name] = e.code;',
    '  }',
    '}',
    'console.log(JSON.stringify(result));',
    '',
  ].join('\n'),
  // node:wasi warns that it is experimental, but not when a napi-rs WebAssembly binding loads it.
  '/tmp/st/node_modules/@fake/binding-wasm32-wasi/package.json': '{"name":"@fake/binding-wasm32-wasi","main":"index.js"}',
  '/tmp/st/node_modules/@fake/binding-wasm32-wasi/index.js': "require('node:wasi');\nconsole.log('binding loaded');\n",
  '/tmp/st/wasi-binding.js': "require('@fake/binding-wasm32-wasi');\n",
  '/tmp/st/wasi-plain.js': "require('node:wasi');\nconsole.log('plain loaded');\n",
  // import() in code a Function compiled resolves against the file that called Function.
  '/tmp/st/sub/dep.mjs': "export const x = 'dep';\n",
  '/tmp/st/sub/caller.js': "new Function('p', 'return import(p)')('./dep.mjs').then((m) => console.log('import', m.x), (e) => console.log('import failed', e.code));\n",
  '/tmp/st/sites.js': "function here() { return require('util').getCallSites(); }\nconst s = here();\nconsole.log(s[0].functionName, s[0].scriptName, typeof s[0].lineNumber);\n",
};

/** node's arguments for the case that tells whether frames of programs name their files: it prints true or false. */
export const FILES_CASE = ['/tmp/st/files.js'];

export interface StackCase {
  name: string;
  /** node's arguments (run in /root). */
  args: string[];
  code: number;
  /** stdout and stderr together, where frames of programs name their files or not: exactly this, or matching each pattern. */
  out: (files: boolean) => string | RegExp[];
}

const where = (files: boolean, file: string, line?: number): string => (files ? `${file}${line ? `:${line}:\\d+` : ''}` : '<anonymous>');

export const STACK_CASES: StackCase[] = [
  {
    name: 'an uncaught error: the source line, the stack, the version',
    args: ['/tmp/st/throw.js'],
    code: 1,
    out: (files) => [
      new RegExp(
        `^${files ? "/tmp/st/throw\\.js:2\\n {2}throw new RangeError\\('boom'\\);\\n *\\^\\n\\n" : ''}RangeError: boom\\n {4}at thrower \\(${where(files, '/tmp/st/throw\\.js', 2)}\\)\\n( {4}at .*\\n)+\\nNode\\.js v\\d+\\.\\d+\\.\\d+\\n$`,
      ),
    ],
  },
  {
    // Its message is the engine's own.
    name: 'an uncaught error the engine throws',
    args: ['/tmp/st/null.js'],
    code: 1,
    out: (files) => [new RegExp(`(^|\\n\\n)TypeError: [^\\n]+\\n {4}at read \\(${where(files, '/tmp/st/null\\.js', 3)}\\)\\n`)],
  },
  {
    name: "console.log of the engine's error and of Node's",
    args: ['/tmp/st/log.js'],
    code: 0,
    out: (files) => [
      new RegExp(`^TypeError: [^\\n]+\\n {4}at ${files ? '.*/tmp/st/log\\.js:1:\\d+\\)?' : '<anonymous>'}\\n`),
      /\nTypeError \[ERR_INVALID_ARG_TYPE\]: The "path" argument must be [^\n]+\n( {4}at .*\n)+ {2}code: 'ERR_INVALID_ARG_TYPE'\n\}\n$/,
    ],
  },
  {
    name: 'Error.captureStackTrace, prepareStackTrace and stackTraceLimit',
    args: ['/tmp/st/capture.js'],
    code: 0,
    out: (files) => `Custom: hi\n    at outer (${files ? '/tmp/st/capture.js' : '<anonymous>'})\ntrue named true\n${files ? '/tmp/st/capture.js' : 'null'}\n10 10\n3\n`,
  },
  { name: "agent-base's protocol getter", args: ['/tmp/st/agent.js'], code: 0, out: () => '{"https":"https:","http":"http:"}\n' },
  { name: 'node:wasi loaded by a napi-rs binding', args: ['/tmp/st/wasi-binding.js'], code: 0, out: () => 'binding loaded\n' },
  { name: 'node:wasi loaded by anything else', args: ['/tmp/st/wasi-plain.js'], code: 0, out: () => [/^plain loaded\n[^\n]*ExperimentalWarning: WASI is an experimental feature/] },
  {
    // Without the caller's file the import has no referrer: the relative specifier is not found.
    name: 'import() in a Function',
    args: ['/tmp/st/sub/caller.js'],
    code: 0,
    out: (files) => (files ? 'import dep\n' : 'import failed ERR_MODULE_NOT_FOUND\n'),
  },
  { name: 'util.getCallSites', args: ['--no-warnings', '/tmp/st/sites.js'], code: 0, out: (files) => `here ${files ? '/tmp/st/sites.js' : ''} number\n` },
];
