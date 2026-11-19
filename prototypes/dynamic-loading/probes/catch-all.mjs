// Which throws from JavaScript does a WebAssembly catch_all catch? (question 10)
//
//   node prototypes/dynamic-loading/probes/catch-all.mjs
//
// h5box's execve and longjmp leave the program's frames with a JavaScript
// exception; C++ cleanups and Rust's unwinding are catch_all handlers. A trap
// is not an exception to WebAssembly: if a trap's RuntimeError stays
// uncatchable after JavaScript has caught and thrown it again, the runtime
// could unwind through C++ code without running its handlers.

import binaryen from 'binaryen';

const B = binaryen;
function swallowModule() {
  const m = new B.Module();
  m.setFeatures(B.Features.ExceptionHandling | B.Features.ReferenceTypes);
  m.addFunctionImport('imp', 'env', 'imp', B.none, B.none);
  // swallow(): try { imp(); return 0 } catch_all { return 1 }
  const body = m.try('', m.block(null, [m.call('imp', [], B.none), m.return(m.i32.const(0))]), [], [m.return(m.i32.const(1))]);
  m.addFunction('swallow', B.none, B.i32, [], m.block(null, [body, m.i32.const(2)], B.i32));
  m.addFunctionExport('swallow', 'swallow');
  if (!m.validate()) throw new Error('invalid module');
  const bytes = m.emitBinary();
  m.dispose();
  return new WebAssembly.Module(bytes);
}
function trapFunction() {
  const m = new B.Module();
  m.addFunction('trap', B.none, B.none, [], m.unreachable());
  m.addFunctionExport('trap', 'trap');
  const bytes = m.emitBinary();
  m.dispose();
  return new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports.trap;
}

const trap = trapFunction();
let trapError;
try {
  trap();
} catch (err) {
  trapError = err;
}
const tag = new WebAssembly.Tag({ parameters: [] });
const cases = {
  'a plain object (as ExecUnwind)': () => {
    throw { kind: 'exec' };
  },
  'a JS Error': () => {
    throw new Error('x');
  },
  "a trap's RuntimeError, caught in JS and thrown again": () => {
    throw trapError;
  },
  'a trap in a wasm function the import calls': () => trap(),
  'WebAssembly.Exception with a tag made in JS': () => {
    throw new WebAssembly.Exception(tag, []);
  },
};
const mod = swallowModule();
for (const [name, fn] of Object.entries(cases)) {
  const inst = new WebAssembly.Instance(mod, { env: { imp: fn } });
  let r;
  try {
    r = inst.exports.swallow() === 1 ? 'caught by catch_all' : 'not thrown?';
  } catch (err) {
    r = `went through catch_all (${err?.constructor?.name ?? typeof err})`;
  }
  console.log(`${name}: ${r}`);
}
console.log(`engine: Node ${process.version}`);
