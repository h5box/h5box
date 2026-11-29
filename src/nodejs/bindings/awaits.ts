// Rewriting `await` so that the async context frame (asynccontext.ts) is the
// one of the code that awaited when it resumes, as V8 does for Node with its
// continuation-preserved embedder data. The rewrite only puts text in (no
// line breaks: edits.ts maps the columns back) and is done on acorn's tree of
// a CommonJS module, a script or an ES module (bindings/esm.ts):
//
//   await X   ->  __h5box_ac.r(await (__h5box_t = X, __h5box_a = __h5box_ac.c(), __h5box_t),
//                               __h5box_a, __h5box_a = __h5box_t = void 0)
//
// c() notes the frame once X is evaluated (as V8 does, at the await itself),
// r() sets it again when the function resumes with a value; `await` keeps its
// line and stands for the original one in stack traces. When the awaited value
// rejects, the function resumes in a catch or finally block instead, if any:
// those of a try statement guarding an await of its own function begin with
// `if (__h5box_a !== void 0) __h5box_ac.s(__h5box_a), __h5box_a = void 0;`,
// which sets the frame when (and only when) such an await threw. The locals
// are declared at the start of the function's body (after its directives); an
// async arrow function's expression body becomes `{let ...; return body}`
// (with the body's parentheses, which acorn's tree leaves out).
// `for await` notes the frame before the loop, and sets it again at the start
// of each turn and after the loop (the turns' awaits are the loop's own).
// Node's lib/ is rewritten the same way when the runtime is built
// (tools/nodejs/build.mjs): its own async functions call the program's code.

import { AWAIT_HOOK } from '../asynccontext.ts';
import type { Edit } from '../edits.ts';
import type { AnyObject } from '../runtime.ts';

/** A quick look before parsing: no `await` in the text, nothing to rewrite. */
export const MAY_AWAIT = /\bawait\b/;

const T = '__h5box_t';
const A = '__h5box_a';
const RESTORE = `if (${A} !== void 0) ${AWAIT_HOOK}.s(${A}), ${A} = void 0;`;

interface Scope {
  /** The async function (null for a module's top level, whose locals the caller declares). */
  node: AnyObject | null;
  locals: Set<string>;
  loops: number;
}

interface Try {
  node: AnyObject;
  /** Which part of the try statement the code is in. */
  part: 'block' | 'handler';
  restore: Set<'handler' | 'finalizer'>;
}

interface State {
  scope: Scope | null;
  tries: Try[];
  /** Where a for await statement's replacement starts: at its labels, if any. */
  labelStart: number | null;
}

/** Where a function body's statements start: after its directives ('use strict' must stay first). */
function afterDirectives(body: AnyObject): number {
  let at = body.start + 1;
  for (const s of body.body) {
    if (s.type !== 'ExpressionStatement' || typeof s.directive !== 'string') break;
    at = s.end;
  }
  return at;
}

/** Where an arrow function's expression body begins in `src`: at its first parenthesis, if parenthesized. */
function expressionStart(src: string, node: AnyObject): number {
  // Between the parameters and the body: `)`, `=>`, `(`, white space and comments.
  let arrow = false;
  for (let i = node.params.length ? node.params[node.params.length - 1].end : node.start; i < node.body.start; ) {
    if (src.startsWith('/*', i)) i = src.indexOf('*/', i + 2) + 2;
    else if (src.startsWith('//', i)) i = src.indexOf('\n', i);
    else if (src.startsWith('=>', i)) (arrow = true), (i += 2);
    else if (arrow && src[i] === '(') return i;
    else i++;
  }
  return node.body.start;
}

/** True when a block/program already begins with our synthesized __h5box_* declarations (e.g. stringified fn). */
function alreadyRewritten(container: AnyObject): boolean {
  const list = container.body as AnyObject[] | undefined;
  if (!Array.isArray(list)) return false;
  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    if (s.type === 'ExpressionStatement' && typeof s.directive === 'string') continue;
    return (
      s.type === 'VariableDeclaration' &&
      Array.isArray(s.declarations) &&
      s.declarations.some((d: AnyObject) => d.id?.type === 'Identifier' && typeof d.id.name === 'string' && d.id.name.startsWith('__h5box_'))
    );
  }
  return false;
}

/**
 * The edits that rewrite the awaits in `ast` (acorn's Program of `src`, with acorn-walk's `walk`). For an ES
 * module, `topLevel` collects the locals its top-level awaits need, which the module's prologue declares.
 */
export function awaitEdits(
  src: string,
  ast: AnyObject,
  walk: AnyObject,
  topLevel?: Set<string>,
  topLevelHook?: string,
): Edit[] {
  if (alreadyRewritten(ast)) return [];
  const edits: Edit[] = [];
  // Where `await` is in the text: a function without one has nothing to rewrite (most of a big file's functions).
  const awaits = Array.from(src.matchAll(/\bawait\b/g), (m) => m.index);
  const awaitIn = (start: number, end: number): boolean => {
    let lo = 0;
    let hi = awaits.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (awaits[mid] < start) lo = mid + 1;
      else hi = mid;
    }
    return lo < awaits.length && awaits[lo] < end;
  };
  const insert = (at: number, text: string): number => edits.push({ start: at, end: at, text });
  const declare = ({ node, locals }: Scope): void => {
    if (!node || locals.size === 0) return;
    const decl = `let ${[...locals].join(', ')};`;
    // Before what else goes in at the same place (a `for await` that is the body's first statement).
    const declareAt = (at: number, text: string): number => edits.unshift({ start: at, end: at, text });
    if (!node.expression) declareAt(afterDirectives(node.body), decl);
    // `return` and the body on one line: no semicolon goes in between.
    else declareAt(expressionStart(src, node), `{${decl} return `) && insert(node.end, '}');
  };
  const top: Scope | null = topLevel ? { node: null, locals: topLevel, loops: 0 } : null;
  walk.recursive(ast, { scope: top, tries: [], labelStart: null } satisfies State, {
    Function(node: AnyObject, st: State, c: (n: AnyObject, s: State, type?: string) => void) {
      if (!awaitIn(node.start, node.end)) return;
      if (node.body?.type === 'BlockStatement' && alreadyRewritten(node.body)) return;
      const scope: Scope | null = node.async ? { node, locals: new Set(), loops: 0 } : null;
      const inner: State = { scope, tries: [], labelStart: null };
      for (const p of node.params) c(p, inner, 'Pattern');
      c(node.body, inner, node.expression ? 'Expression' : 'Statement');
      if (scope) declare(scope);
      void st;
    },
    TryStatement(node: AnyObject, st: State, c: (n: AnyObject, s: State, type?: string) => void) {
      const t: Try = { node, part: 'block', restore: new Set() };
      c(node.block, { ...st, tries: [...st.tries, t], labelStart: null }, 'Statement');
      if (node.handler) {
        if (node.handler.param) c(node.handler.param, st, 'Pattern');
        c(node.handler.body, { ...st, tries: [...st.tries, { ...t, part: 'handler' }], labelStart: null }, 'Statement');
      }
      if (node.finalizer) c(node.finalizer, { ...st, labelStart: null }, 'Statement');
      if (t.restore.has('handler')) insert(node.handler.body.start + 1, RESTORE);
      if (t.restore.has('finalizer')) insert(node.finalizer.start + 1, RESTORE);
    },
    AwaitExpression(node: AnyObject, st: State, c: (n: AnyObject, s: State, type?: string) => void) {
      c(node.argument, st, 'Expression');
      if (!st.scope) return;
      for (const t of st.tries) {
        if (t.part === 'block') {
          if (t.node.handler) t.restore.add('handler');
          if (t.node.finalizer) t.restore.add('finalizer');
        } else if (t.node.finalizer) t.restore.add('finalizer');
      }
      st.scope.locals.add(T).add(A);
      const trackTop = !st.scope.node && topLevelHook;
      const beforeSuspend = trackTop ? `, ${topLevelHook}(${node.start})` : '';
      const afterResume = trackTop ? `${topLevelHook}(-1), ` : '';
      edits.push(
        // The keyword only: what follows it (space, a parenthesis) stays.
        { start: node.start, end: node.start + 'await'.length, text: `${AWAIT_HOOK}.r(await (${T} =` },
        { start: node.end, end: node.end, text: `, ${A} = ${AWAIT_HOOK}.c()${beforeSuspend}, ${T}), ${A}, ${afterResume}${A} = ${T} = void 0)`, order: -(node.start + 1) },
      );
    },
    LabeledStatement(node: AnyObject, st: State, c: (n: AnyObject, s: State, type?: string) => void) {
      const labelled = node.body.type === 'LabeledStatement' || node.body.type === 'ForOfStatement';
      c(node.body, { ...st, labelStart: labelled ? (st.labelStart ?? node.start) : null }, 'Statement');
    },
    ForOfStatement(node: AnyObject, st: State, c: (n: AnyObject, s: State, type?: string) => void) {
      const inner: State = { ...st, labelStart: null };
      c(node.left, inner, 'ForInit');
      c(node.right, inner, 'Expression');
      c(node.body, inner, 'Statement');
      if (!node.await || !st.scope) return;
      const noted = `__h5box_l${++st.scope.loops}`;
      st.scope.locals.add(noted);
      const set = `${AWAIT_HOOK}.s(${noted});`;
      const trackTop = !st.scope.node && topLevelHook;
      const mark = trackTop ? `${topLevelHook}(${node.start});` : '';
      const clear = trackTop ? `${topLevelHook}(-1);` : '';
      const start = st.labelStart ?? node.start;
      insert(start, `{${noted} = ${AWAIT_HOOK}.c(); ${mark}`);
      if (node.body.type === 'BlockStatement') {
        insert(node.body.start + 1, set);
        if (mark) insert(node.body.end - 1, mark);
      } else {
        insert(node.body.start, `{${set} `);
        insert(node.body.end, ` ${mark}}`);
      }
      insert(node.end, ` ${clear}${set}}`);
    },
  });
  return edits;
}
