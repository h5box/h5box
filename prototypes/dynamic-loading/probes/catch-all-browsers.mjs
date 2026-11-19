// probes/catch-all.mjs in the three browsers (Playwright): which throws from
// JavaScript does a WebAssembly catch_all catch, and does a trap's error stay
// uncatchable after JavaScript has caught and thrown it again?
//
//   node prototypes/dynamic-loading/probes/catch-all-browsers.mjs [chromium firefox webkit]
//
// Needs the playwright package and its browsers (the regression image has them).

import { createRequire } from 'node:module';
import binaryen from 'binaryen';

// As tests/e2e/run.mjs: Playwright comes from the environment (NODE_PATH), not package.json.
const { chromium, firefox, webkit } = createRequire(import.meta.url)('playwright');

const B = binaryen;
function swallow() {
  const m = new B.Module();
  m.setFeatures(B.Features.ExceptionHandling | B.Features.ReferenceTypes);
  m.addFunctionImport('imp', 'env', 'imp', B.none, B.none);
  const body = m.try('', m.block(null, [m.call('imp', [], B.none), m.return(m.i32.const(0))]), [], [m.return(m.i32.const(1))]);
  m.addFunction('swallow', B.none, B.i32, [], m.block(null, [body, m.i32.const(2)], B.i32));
  m.addFunctionExport('swallow', 'swallow');
  const bytes = m.emitBinary();
  m.dispose();
  return [...bytes];
}
function trap() {
  const m = new B.Module();
  m.addFunction('trap', B.none, B.none, [], m.unreachable());
  m.addFunctionExport('trap', 'trap');
  const bytes = m.emitBinary();
  m.dispose();
  return [...bytes];
}

// Runs in the page (or here, under Node, for comparison).
function probe([swallowBytes, trapBytes]) {
  const trapFn = new WebAssembly.Instance(new WebAssembly.Module(new Uint8Array(trapBytes))).exports.trap;
  let trapError;
  try {
    trapFn();
  } catch (err) {
    trapError = err;
  }
  const tag = new WebAssembly.Tag({ parameters: [] });
  const cases = {
    'plain object': () => {
      throw { kind: 'exec' };
    },
    'JS Error': () => {
      throw new Error('x');
    },
    'trap error thrown again': () => {
      throw trapError;
    },
    'trap inside the import': () => trapFn(),
    'WebAssembly.Exception (JS tag)': () => {
      throw new WebAssembly.Exception(tag, []);
    },
  };
  const mod = new WebAssembly.Module(new Uint8Array(swallowBytes));
  const out = {};
  for (const [name, fn] of Object.entries(cases)) {
    const inst = new WebAssembly.Instance(mod, { env: { imp: fn } });
    try {
      out[name] = inst.exports.swallow() === 1 ? 'caught by catch_all' : '?';
    } catch (err) {
      out[name] = `went through (${err?.constructor?.name ?? typeof err})`;
    }
  }
  return out;
}

const bytes = [swallow(), trap()];
console.log(`node ${process.version}:`, JSON.stringify(probe(bytes)));
const names = process.argv.slice(2);
for (const [name, type] of Object.entries({ chromium, firefox, webkit })) {
  if (names.length && !names.includes(name)) continue;
  const browser = await type.launch();
  try {
    const page = await browser.newPage();
    const r = await page.evaluate(probe, bytes);
    console.log(`${name} ${browser.version()}:`, JSON.stringify(r));
  } catch (err) {
    console.log(`${name}: ${err.message.split('\n')[0]}`);
  } finally {
    await browser.close();
  }
}
