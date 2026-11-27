// 没装 npm 依赖时跑 node-checks.ts 用：给 picomatch 一个替身（只有审计的路径过滤用它，这里的复现不设过滤）。
// node --import ./docs/security/repro/stub-picomatch.mjs docs/security/repro/node-checks.ts
import { register } from 'node:module';

register(
  'data:text/javascript,' +
    encodeURIComponent(
      "export async function resolve(s, c, next) { return s === 'picomatch/posix.js' ? { url: 'data:text/javascript,export default function pm(){return()=>false}', shortCircuit: true } : next(s, c); }",
    ),
);
