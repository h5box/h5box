# 盒里 `vite build` 时 Rolldown 的 wasm 绑定偶发 panic：查因报告

门槛上两次出现（[testing.md](testing.md) 偶发清单“没查清（上游的程序，集成）”一条：11-21 `nodejs-vite.test.ts`，11-22
`nodejs-frontend.test.ts` 的 react-ts 模板），报错都是

```
thread '…' panicked at …/parking_lot_core-0.9.12/src/thread_parker/wasm.rs:26:9:
Parking not supported on this platform
…
RuntimeError: unreachable
```

本文只查因、不改代码。查的时候没有工作站，Playwright 的 Chromium 下载不到，所以全部在 Node 宿主上做。

## 结论

- **根因在上游的绑定里。** 夹具用的 `@rolldown/binding-wasm32-wasi` 1.2.19（Vite 8.3.8 带的）把 `parking_lot_core` 0.9.12 编了进去。
  这个版本给 wasm 目标的线程停靠器（`thread_parker/wasm.rs`）根本不会停靠，一要停靠就 panic。
  绑定里的 `dashmap` 6.2.1 的分片锁有争用时，先自旋约 10 次（后 7 次调 `sched_yield`），锁还没放开就去停靠，于是 panic。
  所以只要“两个线程抢同一个分片，且持锁的线程在这 10 次里没被调度到”，构建就崩。
- **盒里比原生容易崩，因为盒里的 WASI `sched_yield` 是空操作。** `src/shared/wasi.ts` 的 `sched_yield`（当时在 `src/nodejs/bindings/wasi.ts:462`）直接返回成功。
  原生 Node（uvwasi）的 `sched_yield` 真的让出 CPU，CPU 超订时每次要等约 20 ms（中位数），10 次自旋就是上百毫秒，持锁的线程总能跑完。
  盒里 10 次自旋不到 1 微秒，持锁线程只要这时被抢占，就崩。门槛上集成一道 11 路并行，CPU 超订，正是这种情形。
- **在原生 Node 上复现出来了，换的只有这一点。** 同一个绑定、同一份工程，把原生的 `sched_yield` 换成空操作并超订 CPU：
  10/60、22/60、13/30、17/60 次崩，panic 的位置和报错文字与门槛记下的相同；`sched_yield` 照原样：0/60。
- **上游已修。** 绑定 1.3.4（11-26 发布，Vite 8.4.0 依赖的 `rolldown ~1.3.2` 解析到它）改用 `parking_lot_core` 0.10.0，
  wasi 目标走 pthread 的停靠器，panic 的字符串已不在二进制里。同样的空操作加超订：0/60；在盒里构建也正常。
- **修在哪：** 主修是把夹具升到 Vite 8.4.0（绑定 1.3.4），归改测试与夹具的一方（锁文件在 `tests/fixtures/` 下）。
  运行时可选做一个缓解：让 WASI 的 `sched_yield` 真的让出一点时间（`Atomics.wait` 睡 1 ms），在原生上模拟能把 17/60 降到 2/60，但去不掉。内核不用改。
- **没在盒里复现出来。** 盒里共跑了 400 多次，都没崩；但在 CPU 超订下抓到一次绑定走进了同一条 `dashmap` 慢路径（与原生崩溃的调用栈相同），
  只是那次持锁线程没被抢占。浏览器里没验证。在工作站上该怎么跑见文末“没验证的与建议在工作站上跑的”。

## 复现

### 各种条件下的次数

“大工程”是夹具 `vite` 加 1500 个互相引用的模块和资源（脚本见下文 `mkbig.mjs`），让绑定的线程多抢共享的表。
“超订”是用 `taskset` 把构建和 6 个死循环的 `node -e 'for(;;);'` 关在同 2 个核上。原生 Node 是 22.23.5。

| 在哪 | 工程 | 条件 | 次数 | panic |
|---|---|---|---|---|
| 原生 | react-ts、vanilla、大工程 | 空闲串行、4 路并行、单核、加探针、大工程，`sched_yield` 照原样 | 391 | 0 |
| 盒里 | react-ts、vanilla、大工程 | 串行 120、4 路 120、单核 20、4 路加 12 个死循环 60、大工程各种 84 | 404 | 0 |
| 原生 | 大工程 | 6 路 × 10，2 核 + 6 个死循环，`sched_yield` **空操作** | 60 | **10** |
| 原生 | 大工程 | 同上，死循环更多（没控住数目的一轮） | 60 | **22** |
| 原生 | 大工程 | 同上 6 路 × 5，带完整调用栈 | 30 | **13** |
| 原生 | 大工程 | 同上 6 路 × 10，与下面“睡 1 ms”同一批 | 60 | **17** |
| 原生 | 大工程 | 2 核 + 6 个死循环，`sched_yield` 照原样 | 60 | 0 |
| 原生 | 大工程，绑定换成 1.3.4 | 2 核 + 6 个死循环，`sched_yield` 空操作 | 60 | 0 |
| 原生 | 大工程 | 2 核 + 6 个死循环，`sched_yield` 改成睡 1 ms / 5 ms | 60 / 60 | 2 / 1 |
| 盒里 | 大工程，绑定换成 1.3.4 | 空闲 6 次，2 核 + 6 个死循环 18 次 | 24 | 0 |

稳定复现的办法就是第 3 行：**原生 Node + 同一个绑定 + `sched_yield` 空操作 + CPU 超订**，六分之一到四成的构建会崩。
空闲时串行、只加并行、只加负载，在原生和盒里都复现不了。

### 复现的步骤

在仓库根目录、`npm ci` 之后：

```sh
node tools/nodejs/fetch-fixtures.mjs vite          # 得到 node_modules/.cache/h5box-fixtures/vite
W=/tmp/rp; mkdir -p $W && cp -r node_modules/.cache/h5box-fixtures/vite $W/big
node mkbig.mjs $W/big 1500                         # 大工程
# 6 个死循环和构建关在同 2 个核上
for i in 1 2 3 4 5 6; do taskset -c 0,1 timeout 1500 node -e 'for(;;);' & done
WASI_YIELD_NOOP=1 NODE_OPTIONS="--import $PWD/yield.mjs --stack-trace-limit=100" RUST_BACKTRACE=full \
  taskset -c 0,1 ./loop.sh $W/big 10 6 noop        # 6 路 × 10 次，最后一行数出 panic 的次数
```

`yield.mjs`（预加载，把这个进程里所有 `node:wasi` 实例的 `sched_yield` 换掉；`WASI_YIELD_LOG` 记下每次调用时的 wasm 调用栈）：

```js
import wasi from 'node:wasi';
import { threadId } from 'node:worker_threads';
import { appendFileSync } from 'node:fs';
const Orig = wasi.WASI;
wasi.WASI = class extends Orig {
  constructor(...a) {
    super(...a);
    const real = this.wasiImport.sched_yield;
    this.wasiImport.sched_yield = (...args) => {
      if (process.env.WASI_YIELD_LOG) {
        const st = new Error().stack.split('\n').filter((l) => l.includes('wasm-function')).slice(0, 14)
          .map((l) => l.replace(/.*wasm-function\[(\d+)\].*/, '$1')).join('<');
        appendFileSync(process.env.WASI_YIELD_LOG, `${process.pid} t${threadId} ${performance.now().toFixed(3)} ${st}\n`);
      }
      if (process.env.WASI_YIELD_NOOP === '1') return 0;                       // 像盒里那样
      if (process.env.WASI_YIELD_SLEEP_MS) {                                   // 运行时缓解的样子
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.WASI_YIELD_SLEEP_MS));
        return 0;
      }
      return real(...args);
    };
  }
};
(await import('node:module')).syncBuiltinESMExports();
```

`loop.sh <工程> <每路次数> <路数> <标签>`：

```sh
src=$1; runs=$2; par=$3; tag=$4; out=out/$tag; mkdir -p $out
for p in $(seq 1 $par); do [ -d w/$tag-$p ] || { mkdir -p w; cp -r $src w/$tag-$p; }; done
one() { for i in $(seq 1 $runs); do
  (cd w/$tag-$1 && timeout 120 node node_modules/vite/bin/vite.js build > ../../$out/$1-$i.log 2>&1; echo "exit $?" >> ../../$out/$1-$i.log)
done; }
for p in $(seq 1 $par); do one $p & done; wait
echo "$tag: runs=$(ls $out/*.log | wc -l) parking_panic=$(grep -l 'Parking not supported' $out/*.log | wc -l)"
```

`mkbig.mjs <工程> <模块数>`：

```js
import { mkdirSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
const [dir, nS] = process.argv.slice(2); const n = Number(nS);
mkdirSync(join(dir, 'src/m'), { recursive: true });
const assets = readdirSync(join(dir, 'src/assets')).filter((f) => /\.(png|svg)$/.test(f));
for (let i = 0; i < n; i++) {
  const deps = [(i * 7 + 1) % n, (i * 13 + 5) % n].filter((d) => d > i);
  let s = deps.map((d) => `import { v as v${d} } from './m${d}.js';\n`).join('') + `import { h } from '../helper.js';\n`;
  const a = assets.length && i % 4 === 0 ? `a${i}${assets[i % assets.length].slice(-4)}` : null;
  if (a) { copyFileSync(join(dir, 'src/assets', assets[i % assets.length]), join(dir, 'src/m', a)); s += `import img from './${a}';\n`; }
  s += `export const v = h(${i}, [${deps.map((d) => `v${d}`).join(', ')}]${a ? ', img' : ''});\n`;
  writeFileSync(join(dir, `src/m/m${i}.js`), s);
}
writeFileSync(join(dir, 'src/helper.js'), 'export const h = (i, deps, x) => [i, deps.length, x];\n');
let main = ''; for (let i = 0; i < n; i++) main += `import { v as v${i} } from './m/m${i}.js';\n`;
writeFileSync(join(dir, 'src/main.js'), main + `console.log(${n});\n`);
```

盒里那几百次用的是 `bootH5Box({ jsExecutables: true })`，把 `demo/apps/node.jsexe` 装到 `/usr/bin/node`、工程装到 `/root/app`，
在盒里跑 `node node_modules/vite/bin/vite.js build`，几路就起几个盒子（和 `nodejs-vite.test.ts` 的做法一样）。

## 崩溃现场

原生复现时的输出（门槛上那两次记下的是同一处 `wasm.rs:26` 和同一句话，随后同样是 `unreachable`）：

```
Rolldown panicked. This is a bug in Rolldown, not your code.
thread '<unnamed>' (2) panicked at /home/runner/.cargo/registry/src/index.crates.io-1949cf8c6b5b557f/parking_lot_core-0.9.12/src/thread_parker/wasm.rs:26:9:
Parking not supported on this platform
thread 'tokio-rt-worker' (4) panicked at …/parking_lot_core-0.9.12/src/thread_parker/wasm.rs:26:9:
Parking not supported on this platform
worker (tid = 45) sent an error! unreachable
Error [RuntimeError]: unreachable
    at wasm://wasm/02e1f612:wasm-function[33779]:0xa056eb
    …
```

- **哪个线程：** 每次 2–4 个线程一起 panic，其中总有一个是 tokio 的工作线程（`tokio-rt-worker`），其余是不具名的线程（rayon 或 napi 的工作池）。
  它们都是 wasi-threads 的线程，在宿主上就是 `worker_threads` 里的 Worker（`@napi-rs/wasm-runtime` / emnapi 起的），
  `unreachable` 是 Rust 的 `abort` 在 wasm 里的样子，由那个 Worker 报给主线程，整个构建退出。
- **不涉及系统调用，也不涉及内核管的共享内存区。** 崩在绑定自己的 wasm 线性内存（一块 `SharedArrayBuffer`）里的一把锁上，
  panic 之前最后一次进出 WASI 是 `sched_yield`（空操作）。内核、页表、文件系统都不在这条路上。
- **完整的 trap 栈**（`--stack-trace-limit=100`，下表的函数号是 V8 的 `wasm-function[...]`，等于 `wasm-dis` 里的 `$` 号加 117 个导入；
  “是什么”是从函数里引用的 panic `Location`（源文件:行）认出来的）：

| 栈帧 | 是什么 |
|---|---|
| 33779 ← 33608 ← … ← 22737 ← 4482 ← 18773 ← 33234 ← 27974 ← 25846 | `std` 的 panic 与 abort |
| **18381** | `parking_lot_core` 0.9.12 `WordLock::lock_slow`：哈希表一个桶的锁，自旋 10 次后调 `ThreadParker::prepare_park` → `wasm.rs:26` |
| **1431** | `dashmap` 6.2.1 `RwLock` 的写锁慢路径（`lock.rs:149/152/159`），里面是 `parking_lot_core::park`（`parking_lot.rs:135`、`363`） |
| 13117 ← 17393 | 对一个 `DashMap` 的写入 |
| 125、5602、4512 | `rolldown` 的模块加载任务（`module_loader/module_task.rs:79/80/87/252`，插件钩子 `plugin_driver/build_hooks.rs:415`） |
| 21603 … 1876、276 … 28775 | tokio 多线程调度器（`runtime/task/core.rs:373`、`scheduler/multi_thread/worker.rs`），线程入口 |

13 次里 12 次是上面这条（停靠时去锁哈希表的桶，桶也被抢着，`WordLock` 自旋完要停靠 → panic）；
1 次是 `31897`（`wasm.rs:26`，`prepare_park` 本身）← `3914`（`dashmap` 写锁慢路径，`park` 被内联，`parking_lot.rs:363`）← `4726` ← 13117 ← 17393，
即分片锁自旋完直接停靠 → panic。两条都从 `dashmap` 的分片锁起头。

## 根因的证据

### 静态：两个依赖的源码

- `parking_lot_core` 0.9.12 的 `src/thread_parker/mod.rs` 只在 `feature = "nightly"` 时给 wasm 选 `wasm_atomic.rs`，
  否则选 `wasm.rs`。`wasm.rs` 的 `prepare_park`（第 26 行）、`park`（34 行）、`park_until`、`unpark_lock`（42 行）全是
  `panic!("Parking not supported on this platform")`。
- `parking_lot_core` 0.10.0 的 `mod.rs` 把 `target_os = "wasi"` 归到 `unix.rs`（pthread 的条件变量，wasi-libc 用 `memory.atomic.wait32` 实现），
  可以停靠。
- `dashmap` 6.2.1 的 `src/lock.rs`：`lock_exclusive_slow` / `lock_shared_slow` 先用 `parking_lot_core::SpinWait` 自旋，
  `spin()` 前 3 次是 `cpu_relax(1 << n)`，第 4–10 次是 `thread::yield_now()`（wasi 上就是 `sched_yield`），10 次后返回 `false`，
  接着调 `parking_lot_core::park`（126–137 行）。`park` 先锁哈希表的桶（`WordLock`，有争用时也是自旋 10 次后 `prepare_park`）。
- 1.2.19 的 `rolldown-binding.wasm32-wasi.wasm` 里有这几处 `Location`：`wasm.rs` 第 26 行在线性内存 64966084，34 行 64966100，42 行 64966068。
  引用 26 行的函数有两个：`$18264`（`WordLock` 的慢路径）和 `$31780`（`prepare_park`）。调到 `parking_lot_core::park/unpark`
  的有 `dashmap` 的三个慢路径（`$1314`、`$3455`、`$3797`），它们的调用者里有 `oxc_resolver` 11.24.3 的缓存（`cache_impl.rs:67`）、
  `rolldown_common` 的 `file_emitter.rs`、`rolldown_utils` 的 `make_unique_name.rs`、插件驱动、`vite:resolve` 插件等。
  也就是说，解析和产出文件时的共享表都是 `DashMap`，都可能碰上。
- 1.2.19 的绑定里 `parking_lot_core` 0.9.12 与 0.10.0 同时存在（`thread_parker/wasm.rs` 与 `unix.rs` 两处路径都在），会 panic 的是 0.9.12 那份。
- 1.3.0–1.3.3 的绑定仍含 0.9.12 和那个字符串；1.3.4 只含 `parking_lot_core` 0.10.0 / `parking_lot` 0.13.0，`dashmap` 还是 6.2.1，
  但 panic 的字符串出现 0 次。

### 动态：在 `sched_yield` 上下探针

用上面的 `yield.mjs` 记下每次 `sched_yield` 时的 wasm 调用栈。`dashmap` 自旋里的那次让出，栈里有 `33737`（`SpinWait` 的 yield）：

| 在哪 | 工程 | 构建次数 | 走进 `dashmap` 慢路径的让出 |
|---|---|---|---|
| 原生 | react-ts | 30 | 0 |
| 原生 | 大工程 | 20 | 13（经 `3572` 读锁慢路径与 `3914` 写锁慢路径） |
| 盒里 | react-ts | 30 | 0 |
| 盒里 | 大工程，空闲 | 10 | 0 |
| 盒里 | 大工程，单核 | 8 | 0 |
| 盒里 | 大工程，2 核 + 6 个死循环 | 36 | **1**：`33246<30023<33609<33737<3914<4726<13117<17393<125`，与原生那次崩溃的调用栈同一条 |

所以盒里确实会走进会 panic 的那条慢路径，只是次数少（盒里 JS 一侧慢，绑定的线程挤在一起的机会少），
那一次持锁线程恰好没被抢占，10 次空操作的让出之内锁放开了。

`sched_yield` 本身花的时间（原生，2 核 + 6 个死循环，937 次）：中位数 20 ms，p90 33 ms，p99 48 ms，最多 59 ms。
盒里的 `sched_yield` 不进内核、不让出，花的时间可以不计。

### 对照：只改一处

| 只改的地方 | 2 核 + 6 个死循环，大工程 6 路 × 10 |
|---|---|
| 原生 `sched_yield`（让出） | 0/60 |
| 空操作（像盒里） | 10/60 |
| 空操作，绑定换成 1.3.4 | 0/60 |

## 为什么在这里没在盒里复现出来

要崩得同时满足两件事：(1) 两个线程抢同一个分片或同一个桶，(2) 持锁的线程在 10 次空让出（不到 1 µs）里没被调度到。
(1) 在盒里少：36 次超订的大工程构建只见到一次。(2) 要持锁的线程那一刻被操作系统抢占，本机 4 核上很难凑上。
门槛上集成一道 11 路，每路一个盒子、每个盒子里 Rolldown 又起好几个线程，工作站 16 线程上远远超订，又跑了大量构建，碰上两次说得通。

## 修法与归属

| 修法 | 归谁 | 效果 |
|---|---|---|
| 夹具升到 Vite 8.4.0（`rolldown` 1.3.4）：`tests/fixtures/vite*/package-lock.json` 里 5 份锁的都是绑定 1.2.19，`tools/nodejs/fetch-fixtures.mjs` 的注释写着 Vite 8.3.8 | 改测试与夹具的一方（`tests/` 下） | 去掉根因。本机验证：1.3.4 在原生的“空操作 + 超订”下 0/60，在盒里构建 24 次都正常 |
| 运行时：`src/shared/wasi.ts` 的 `sched_yield` 改成真的让出一点时间，比如用已有的 `sleeper`（216 行，`poll_oneoff` 在 869 行用它）`Atomics.wait(sleeper, 0, 0, 1)` | 运行时 | 缓解，不根治：把自旋的时间从不到 1 µs 拉到几毫秒，持锁线程多半能跑完。见下一节的测量 |
| WALI 的 `SYS_sched_yield`（`src/runtime/wali/syscalls.ts:962`，同样是空操作） | 运行时，可不做 | 与这个 panic 无关（WALI 程序是 Linux 目标，`parking_lot` 走 futex）；只是同样的空让出会让别的自旋锁在超订时多转 |
| 内核 | 不用改 | 崩溃不经过系统调用和内核管的内存 |

上游的问题按仓库的约定不上报，这里只记录；上游也已经在 1.3.4 里修了。

### 运行时的缓解

在原生上模拟这个修法：`yield.mjs` 的 `WASI_YIELD_SLEEP_MS`，让 `sched_yield` 用 `Atomics.wait` 睡一会儿再返回。
条件同上（2 核 + 6 个死循环，大工程 6 路 × 10），同一批里先后跑：

| `sched_yield` | panic | 构建时间的中位数 |
|---|---|---|
| 空操作（现在的盒里） | 17/60 | 7.8 s |
| 睡 1 ms | 2/60 | 8.1 s |
| 睡 5 ms | 1/60 | 8.3 s |
| 原生的真让出（另一批） | 0/60 | 8.0 s |

睡一下能把崩的次数降一个数量级，构建时间几乎不变；但只要持锁线程被抢占得比
10 次让出的总时长还久，就还会崩，所以只是缓解。原生真让出为什么更稳：内核的 `sched_yield` 把线程排到队尾，超订时一等就是十几到几十毫秒，
而且让出期间持锁线程正好能拿到 CPU；`Atomics.wait` 定时睡醒后不管别人跑没跑都回来了。
要做的话建议睡 1 ms 左右（这里 1 ms 与 5 ms 分不出高下），WALI 那边可以顺手一起改；这不能代替升级夹具。

## 没验证的与建议在工作站上跑的

- **没在盒里复现。** 本机只有 4 核，凑不出门槛那种超订。建议在工作站上跑：
  1. 把门槛的集成一道照常 11 路跑，同时只循环 `nodejs-vite.test.ts` 与 `nodejs-frontend.test.ts` 里的构建用例（比如各 30 次），记 panic 的次数，作为基线；
  2. 换上 Vite 8.4.0 的夹具，同样跑，期望 0 次；
     （11-27 在工作站做了这一步，5d25c88：大工程 6 个盒子各 5 次，与集成一道的 24 个文件 11 路同时跑，30 次全部成功、0 次 panic；第 1 步的旧夹具基线没跑。）
  3. 想单独看运行时的缓解，就用旧夹具、改 `sched_yield` 之后再跑一遍。
- **浏览器里没验证。** 浏览器里同一套 `wasi.ts`，`sched_yield` 同样是空操作，机理一样；浏览器的 Worker 都是真线程，
  页面多开时同样超订。浏览器一侧有 Vite 构建的步骤是 `tests/e2e/steps/65-vite-react.mjs`、`66-tailwind.mjs`，可以在 Chromium、Firefox 里多开几页循环这两步，同样数 panic。
- 夹具 `addons-standins` 锁着另一个 wasm 绑定 `@oxc-parser/binding-wasm32-wasi` 0.159.0，查过不含 `parking_lot_core`，没有这个问题。
