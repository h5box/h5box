// node contract-report.mjs FUNCTIONS.jsonl [CRATE]
// The section scanner supplies one {index, bytes, symbol} per locally defined
// Wasm function. `bytes` counts the body including its locals, excluding the
// length prefix. Inlined instructions count toward the surviving body's name.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { rustSymbolOwner } from './contract-symbols.mjs';

const [file, target = 'craft_ui_contract'] = process.argv.slice(2);
if (!file || process.argv.length > 4) {
  console.error('Usage: node contract-report.mjs FUNCTIONS.jsonl [CRATE]');
  process.exit(2);
}

const total = { count: 0, bytes: 0 };
const focus = {
  crate: target,
  total: { count: 0, bytes: 0 },
  modules: new Map(),
  topLevel: new Map(),
  twoLevels: new Map(),
  impls: new Map(),
  families: new Map(),
  instantiatingCrates: new Map(),
  genericPaths: new Map(),
  kinds: new Map(),
};
const crates = new Map();
const unassigned = new Map();
const kinds = new Map();
const largestFunctions = [];

function count(group, name, bytes, index) {
  const stat = group.get(name) ?? { name, count: 0, bytes: 0 };
  stat.count++;
  stat.bytes += bytes;
  if (index !== undefined && (!stat.largest || bytes > stat.largest.bytes)) stat.largest = { index, bytes };
  group.set(name, stat);
}

const bySize = (a, b) => b.bytes - a.bytes;
const lines = createInterface({ input: createReadStream(file), crlfDelay: Infinity });
let lineNumber = 0;
for await (const line of lines) {
  lineNumber++;
  if (!line.trim()) continue;
  const { index, bytes, symbol } = JSON.parse(line);
  if (!Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(bytes) || bytes < 0
      || (symbol != null && typeof symbol !== 'string')) {
    throw new Error(`Invalid function record on line ${lineNumber}`);
  }
  const owner = rustSymbolOwner(symbol);
  total.count++;
  total.bytes += bytes;
  count(kinds, owner.kind, bytes);
  if (owner.crate) count(crates, owner.crate, bytes);
  else count(unassigned, owner.kind, bytes);
  if (owner.crate !== target) continue;

  focus.total.count++;
  focus.total.bytes += bytes;
  const parts = owner.module.split('::');
  count(focus.topLevel, parts[0] || '(crate root)', bytes);
  count(focus.twoLevels, parts.slice(0, 2).join('::') || '(crate root)', bytes);
  count(focus.modules, owner.module || '(crate root)', bytes);
  count(focus.kinds, owner.kind, bytes);
  count(focus.instantiatingCrates, owner.instantiatingCrate ?? '(absent)', bytes);
  count(focus.genericPaths, String(owner.generic), bytes);
  let impl = owner.implType;
  if (owner.trait) impl = `<${impl ?? '_'} as ${owner.trait}>`;
  if (impl) count(focus.impls, `${owner.module} ${impl}`, bytes, index);
  const family = impl ? `${owner.definition} ${impl}` : owner.definition;
  count(focus.families, family, bytes, index);
  largestFunctions.push({ index, bytes, family, kind: owner.kind, symbol });
}

const ranked = (map) => [...map.values()].sort(bySize);
const focusReport = Object.fromEntries(Object.entries(focus).map(([key, value]) =>
  [key, value instanceof Map ? ranked(value) : value]));
focusReport.largestFunctions = largestFunctions.sort(bySize).slice(0, 40);
console.log(JSON.stringify({ total, crates: ranked(crates), unassigned: ranked(unassigned),
  kinds: ranked(kinds), focus: focusReport }, null, 2));
