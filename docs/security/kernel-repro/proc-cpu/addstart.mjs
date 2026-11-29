// Makes the module's start function call the original one (if any) and then the export `maybe_spin`.
import fs from 'node:fs';
import binaryen from '../../../../node_modules/binaryen/index.js';
const [inp, out, fnName = 'maybe_spin'] = process.argv.slice(2);
const m = binaryen.readBinary(fs.readFileSync(inp));
{ const F = binaryen.Features; m.setFeatures(m.getFeatures() | F.Atomics | F.MutableGlobals | F.BulkMemory | F.SignExt | F.NontrappingFPToInt); }
const startRef = m.getStart();
let oldName = null;
if (startRef) oldName = binaryen.getFunctionInfo(startRef).name;
let target = null;
for (let i = 0; i < m.getNumExports(); i++) {
  const e = binaryen.getExportInfo(m.getExportByIndex(i));
  if (e.name === fnName) target = e.value;
}
if (!target) throw new Error('no export ' + fnName);
const body = [];
if (oldName) body.push(m.call(oldName, [], binaryen.none));
body.push(m.call(target, [], binaryen.none));
m.addFunction('h5_new_start', binaryen.none, binaryen.none, [], m.block(null, body));
m.setStart(m.getFunction('h5_new_start'));
if (!m.validate()) throw new Error('invalid');
fs.writeFileSync(out, m.emitBinary());
console.log(`start: ${oldName ?? '(none)'} -> h5_new_start (calls ${oldName ?? ''} then ${target})`);
