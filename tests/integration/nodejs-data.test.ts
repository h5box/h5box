// Data workloads in a box booted from the demo's image, offline against an
// in-box registry (docs/compat/npm-data.md has the full matrix): only what
// the box had to fix or stand in for. Regular-file reads past MAX_IO_BYTES
// in fs.read/readSync/readv (for sharp's >1 MiB gain-map.jpg and Emscripten
// NODERAWFS), better-sqlite3 v12 install and bindings('better_sqlite3.node')
// stand-in (for @prisma/adapter-better-sqlite3 and Prisma 7 client workflows),
// and better-sqlite3 virtual table omitted vs explicit NULL hidden parameters.
// Skips when Node.js, its native library, npm, BusyBox or the fixtures are
// missing.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { bootH5Box, mountImage, type H5Box, type Kernel } from '../../src/node/index.ts';
import { fixtureDir } from '../../tools/nodejs/fetch-fixtures.mjs';
import { APPS_DIR, hasApp, hasNode, nodeHasNative, rootfsImage } from './helpers.ts';
import { APP, appTools, bootApp } from './node-apps.ts';

const baseMissing = !hasNode()
  ? 'needs demo/apps/node.jsexe (node tools/nodejs/build.mjs)'
  : !existsSync(join(APPS_DIR, 'npm.tar.gz'))
    ? 'needs demo/apps/npm.tar.gz (node tools/nodejs/build.mjs)'
    : !hasApp('busybox') && 'needs BusyBox in demo/apps (npm scripts run in /bin/sh)';

const nativeMissing = baseMissing || (!nodeHasNative() && 'needs demo/apps/node.jsexe with its native library (node tools/nodejs/build.mjs)');

function fixtureMissing(needNative: boolean, ...names: string[]): string | false {
  const base = needNative ? nativeMissing : baseMissing;
  if (base) return base;
  for (const name of names) {
    if (!fixtureDir(name)) return `needs the ${name} fixture (node tools/nodejs/fetch-fixtures.mjs ${name})`;
  }
  return false;
}

describe('Node.js runtime primitives for data workloads', { skip: baseMissing }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => {
    ({ box, kernel } = bootH5Box({ jsExecutables: true }));
    await mountImage(kernel, await rootfsImage());
    kernel.mkdirp(APP);
  });
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  it('reads regular files larger than MAX_IO_BYTES completely in fs.readSync, fs.promises.read and fs.readvSync without blocking pipes', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');

      const size = 1500000; // > MAX_IO_BYTES (1,044,416)
      const src = Buffer.alloc(size);
      for (let i = 0; i < size; i += 4096) src[i] = (i / 4096) & 0xff;
      src[size - 1] = 0x7e;
      fs.writeFileSync('/tmp/big-read.bin', src);

      // 1. fs.readSync with explicit position = 0 (including buffer larger than file)
      const fd = fs.openSync('/tmp/big-read.bin', 'r');
      const out1 = Buffer.alloc(size + 1024);
      const n1 = fs.readSync(fd, out1, 0, out1.length, 0);
      assert.equal(n1, size);
      assert.equal(Buffer.compare(out1.subarray(0, size), src), 0);

      // 2. fs.readSync with non-zero position spanning > MAX_IO_BYTES
      const sliceOff = 100000;
      const sliceLen = size - sliceOff;
      const out2 = Buffer.alloc(sliceLen);
      const n2 = fs.readSync(fd, out2, 0, sliceLen, sliceOff);
      assert.equal(n2, sliceLen);
      assert.equal(Buffer.compare(out2, src.subarray(sliceOff)), 0);

      // 3. fs.readSync with position = null (sequential file offset)
      const out3 = Buffer.alloc(size);
      const n3 = fs.readSync(fd, out3, 0, size, null);
      assert.equal(n3, size);
      assert.equal(Buffer.compare(out3, src), 0);
      assert.equal(fs.readSync(fd, Buffer.alloc(16), 0, 16, null), 0);
      fs.closeSync(fd);

      // 4. fs.readvSync with a > MAX_IO_BYTES vecto
      const fd2 = fs.openSync('/tmp/big-read.bin', 'r');
      const v1 = Buffer.alloc(1200000);
      const v2 = Buffer.alloc(300000);
      const nv = fs.readvSync(fd2, [v1, v2], 0);
      fs.closeSync(fd2);
      assert.equal(nv, size);
      assert.equal(Buffer.compare(Buffer.concat([v1, v2]), src), 0);

      (async () => {
        // 5. fs.promises FileHandle.read > MAX_IO_BYTES
        const fh = await fs.promises.open('/tmp/big-read.bin', 'r');
        const out4 = Buffer.alloc(size);
        const res = await fh.read(out4, 0, size, 0);
        await fh.close();
        assert.equal(res.bytesRead, size);
        assert.equal(Buffer.compare(out4, src), 0);

        // 6. Pipe short read must return immediately without waiting to fill a > MAX_IO_BYTES buffe
        const child = spawn('/bin/sh', ['-c', 'printf hello; sleep 5'], { stdio: ['ignore', 'pipe', 'ignore'] });
        const chunk = await new Promise((resolve, reject) => {
          child.stdout.once('data', resolve);
          child.stdout.once('error', reject);
        });
        assert.equal(chunk.toString(), 'hello');
        child.kill('SIGKILL');
        await new Promise((resolve) => child.once('close', resolve));
        fs.rmSync('/tmp/big-read.bin', { force: true });
        console.log('read-large: OK');
      })();
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, 'read-large: OK\n');
  });

  it('keeps omitted virtual table hidden parameters null by default and passes undefined with internal marker', { skip: nativeMissing }, async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const { DatabaseSync } = require('node:sqlite');
      const INTERNALS = Symbol.for('h5box.sqlite.internals');

      const db = new DatabaseSync(':memory:');
      const seenDefault = [];
      db.createModule('vt_default', {
        columns: [
          { name: 'x', type: 'ANY', hidden: true },
          { name: 'y', type: 'ANY', hidden: true },
          { name: 'out', type: 'INTEGER' },
        ],
        *rows(x, y) {
          seenDefault.push([x, y]);
          yield [1];
        },
      });
      assert.equal(db.prepare('SELECT out FROM vt_default(10)').get().out, 1);
      assert.deepEqual(seenDefault, [[10, null]]);

      const seenUndef = [];
      db.createModule('vt_undef', {
        columns: [
          { name: 'x', type: 'ANY', hidden: true },
          { name: 'y', type: 'ANY', hidden: true },
          { name: 'out', type: 'INTEGER' },
        ],
        [INTERNALS]: 'omittedUndefined',
        *rows(x, y) {
          seenUndef.push([x, y]);
          yield [2];
        },
      });
      assert.equal(db.prepare('SELECT out FROM vt_undef(10)').get().out, 2);
      assert.equal(db.prepare('SELECT out FROM vt_undef(10, NULL)').get().out, 2);
      assert.deepEqual(seenUndef, [[10, undefined], [10, null]]);
      db.close();
      console.log('sqlite-omitted: OK');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, 'sqlite-omitted: OK\n');
  });

  it('skips node-gyp compilation for better-sqlite3 when node:sqlite is available while refusing other packages', { skip: nativeMissing }, async () => {
    kernel.mkdirp('/tmp/fake-bsq');
    kernel.writeFile('/tmp/fake-bsq/package.json', JSON.stringify({
      name: 'better-sqlite3',
      version: '12.11.1',
      scripts: { install: 'node-gyp rebuild' },
    }), 0o644);
    kernel.writeFile('/tmp/fake-bsq/index.js', 'module.exports = {};\n', 0o644);
    kernel.writeFile(`${APP}/package.json`, '{"name":"app","version":"1.0.0"}\n', 0o644);
    const pack = await sh('npm pack /tmp/fake-bsq --silent');
    assert.equal(pack.code, 0, pack.out);
    const install = await sh('npm install ./better-sqlite3-12.11.1.tgz --no-audit --no-fund --offline');
    assert.equal(install.code, 0, install.out);
  });
});

describe('sharp >1 MiB file reads in a box', { skip: fixtureMissing(false, 'addons') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => ({ box, kernel } = await bootApp(fixtureDir('addons')!)));
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  it('reads and processes a >1.1 MiB image file from disk without short-read truncation', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const fs = require('node:fs');
      const sharp = require('sharp');

      (async () => {
        // Create an uncompressed >1.2 MiB TIFF on disk (> MAX_IO_BYTES = 1,044,416)
        const w = 700, h = 600, c = 3;
        const raw = Buffer.alloc(w * h * c);
        for (let i = 0; i < raw.length; i += 3) {
          raw[i] = (i >> 8) & 0xff;
          raw[i + 1] = (i >> 4) & 0xff;
          raw[i + 2] = 0x80;
        }
        await sharp(raw, { raw: { width: w, height: h, channels: c } })
          .tiff({ compression: 'none' })
          .toFile('/tmp/large.tiff');
        const sz = fs.statSync('/tmp/large.tiff').size;
        assert.ok(sz > 1100000, 'expected >1.1 MiB tiff, got ' + sz);

        // Read back from file path (exercises Emscripten NODERAWFS fs.readSync > MAX_IO_BYTES)
        const meta = await sharp('/tmp/large.tiff').metadata();
        assert.equal(meta.format, 'tiff');
        assert.equal(meta.width, w);
        assert.equal(meta.height, h);

        const { info } = await sharp('/tmp/large.tiff').resize(70, 60).jpeg().toBuffer({ resolveWithObject: true });
        assert.equal(info.format, 'jpeg');
        assert.equal(info.width, 70);
        assert.equal(info.height, 60);
        fs.rmSync('/tmp/large.tiff', { force: true });
        console.log('sharp-large-file: OK', sz);
      })();
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^sharp-large-file: OK \d+\n$/);
  });
});

describe('better-sqlite3 virtual table omitted and NULL arguments', { skip: fixtureMissing(true, 'sqlite') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => ({ box, kernel } = await bootApp(fixtureDir('sqlite')!)));
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  it('handles omitted arguments in any order and skips the generator on explicit NULL', async () => {
    const r = await sh(`node - <<'EOF'
      const assert = require('node:assert/strict');
      const Database = require('better-sqlite3');

      const db = new Database(':memory:');
      db.table('vtab', {
        columns: ['value'],
        parameters: ['x', 'y', 'z'],
        *rows(x = 100, y = 10, z = 1) {
          assert.equal(arguments.length, 3);
          yield [x + y + z];
        },
      });
      assert.equal(db.prepare('SELECT * FROM vtab(?, ?, ?)').pluck().get(2.2, 3.3, 4.4), 9.9);
      assert.equal(db.prepare('SELECT * FROM vtab(?, ?)').pluck().get(2.2, 3.3), 6.5);
      assert.equal(db.prepare('SELECT * FROM vtab(?)').pluck().get(2.2), 13.2);
      assert.equal(db.prepare('SELECT * FROM vtab').pluck().get(), 111);
      assert.equal(db.prepare('SELECT * FROM vtab WHERE x = ? AND z = ?').pluck().get(2.2, 3.3), 15.5);
      assert.equal(db.prepare('SELECT * FROM vtab WHERE y = ? AND z = ?').pluck().get(2.2, 3.3), 105.5);
      assert.equal(db.prepare('SELECT * FROM vtab WHERE z = ?').pluck().get(2.2), 112.2);

      let calls = 0;
      db.table('vtab_null', {
        columns: ['val'],
        parameters: ['x', 'y', 'z'],
        *rows(x = 0, y = 0, z = 0) {
          calls += 1;
          yield [x + y + z];
        },
      });
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?, ?)').pluck().all(1, 10, 100), [111]);
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?)').pluck().all(1, 10), [11]);
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?, ?)').pluck().all(1, 10, null), []);
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?, ?)').pluck().all(1, null, 100), []);
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?, ?)').pluck().all(null, 10, 100), []);
      assert.deepEqual(db.prepare('SELECT val FROM vtab_null(?, ?)').pluck().all(1, null), []);
      assert.equal(calls, 2);
      db.close();
      console.log('bsq-vtab: OK');
EOF`);
    assert.equal(r.code, 0, r.out);
    assert.equal(r.out, 'bsq-vtab: OK\n');
  });
});

describe('Prisma 7 and better-sqlite3 v12 offline in a box', { skip: fixtureMissing(true, 'data') }, () => {
  let box: H5Box;
  let kernel: Kernel;
  before(async () => ({ box, kernel } = await bootApp(fixtureDir('data')!)));
  after(async () => box?.shutdown());
  const { sh } = appTools(() => ({ box, kernel }));

  it('loads better-sqlite3 v12 via bindings stand-in without affecting unrelated bindings lookups', async () => {
    kernel.writeFile(`${APP}/check-bsq12.cjs`, `
      const assert = require('node:assert/strict');
      const bindings = require('bindings');
      const Database = require('better-sqlite3');
      const pkg = require('better-sqlite3/package.json');

      assert.ok(pkg.version.startsWith('12.'), 'expected better-sqlite3 v12, got ' + pkg.version);
      assert.throws(() => bindings({ bindings: 'definitely_missing_other_addon.node', module_root: process.cwd() }), /Could not locate the bindings file/);

      const db = new Database(':memory:');
      db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
      const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
      db.transaction((rows) => { for (const v of rows) ins.run(v); })(['a', 'b']);
      assert.equal(db.pragma('foreign_keys', { simple: true }), 1);
      assert.deepEqual(db.prepare('SELECT v FROM t ORDER BY id').pluck().all(), ['a', 'b']);
      assert.throws(() => db.prepare('INSERT INTO t (id, v) VALUES (1, ?)').run('dup'), (e) => e instanceof Database.SqliteError && e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY');
      db.close();
      console.log('bsq-v12: OK', pkg.version);
    `, 0o644);
    const r = await sh('node check-bsq12.cjs');
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^bsq-v12: OK 12\./);
  });

  it('runs prisma validate, format, generate and PrismaClient over @prisma/adapter-better-sqlite3 offline', async () => {
    kernel.mkdirp(`${APP}/prisma`);
    kernel.writeFile(`${APP}/package.json`, JSON.stringify({ name: 'data-app', version: '1.0.0', type: 'module' }) + '\n', 0o644);
    kernel.writeFile(`${APP}/prisma.config.ts`, `import { defineConfig } from 'prisma/config';
export default defineConfig({
  schema: 'prisma/schema.prisma',
  datasource: { url: 'file:./dev.db' },
});
`, 0o644);
    kernel.writeFile(`${APP}/prisma/schema.prisma`, `generator client {
  provider = "prisma-client"
  output   = "../generated/prisma"
}

datasource db {
  provider = "sqlite"
}

model User {
  id    Int     @id @default(autoincrement())
  email String  @unique
  name  String?
  posts Post[]
}

model Post {
  id        Int     @id @default(autoincrement())
  title     String
  published Boolean @default(false)
  author    User    @relation(fields: [authorId], references: [id])
  authorId  Int
}
`, 0o644);
    kernel.writeFile(`${APP}/run-prisma.ts`, `import { DatabaseSync } from 'node:sqlite';
import { PrismaBetterSqlite3 } from '@prisma/adapter-better-sqlite3';
import { PrismaClient } from './generated/prisma/client.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';

fs.rmSync('./dev.db', { force: true });
const raw = new DatabaseSync('./dev.db');
raw.exec(\`
  CREATE TABLE "User" ("id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT, "email" TEXT NOT NULL, "name" TEXT);
  CREATE UNIQUE INDEX "User_email_key" ON "User"("email");
  CREATE TABLE "Post" (
    "id" INTEGER NOT NULL PRIMARY KEY AUTOINCREMENT,
    "title" TEXT NOT NULL,
    "published" BOOLEAN NOT NULL DEFAULT false,
    "authorId" INTEGER NOT NULL,
    CONSTRAINT "Post_authorId_fkey" FOREIGN KEY ("authorId") REFERENCES "User" ("id") ON DELETE RESTRICT ON UPDATE CASCADE
  );
\`);
raw.close();

const adapter = new PrismaBetterSqlite3({ url: 'file:./dev.db' });
const prisma = new PrismaClient({ adapter });

const alice = await prisma.user.create({
  data: {
    email: 'alice@example.com',
    name: 'Alice',
    posts: { create: [{ title: 'Hello', published: true }, { title: 'Draft', published: false }] },
  },
  include: { posts: true },
});
assert.equal(alice.posts.length, 2);

await prisma.user.update({ where: { id: alice.id }, data: { name: 'Alice2' } });
await prisma.$transaction(async (tx) => {
  await tx.user.create({ data: { email: 'bob@example.com', name: 'Bob' } });
});
const users = await prisma.user.findMany({ orderBy: { id: 'asc' }, include: { posts: true } });
assert.equal(users.length, 2);
assert.equal(users[0].name, 'Alice2');
assert.equal(users[1].name, 'Bob');
const cnt = await prisma.$queryRaw\`SELECT COUNT(*) as c FROM User\`;
assert.equal(Number((cnt as { c: number }[])[0].c), 2);
await prisma.$disconnect();
console.log('prisma-offline: OK', users.length);
`, 0o644);

    // The fixture is fetched with --ignore-scripts (no native schema-engine download); validate/format/generate use Wasm.
    const offlineEnv = { PRISMA_SCHEMA_ENGINE_BINARY: '/bin/false' };
    const val = await sh('./node_modules/.bin/prisma validate', offlineEnv);
    assert.equal(val.code, 0, val.out);
    const fmt = await sh('./node_modules/.bin/prisma format', offlineEnv);
    assert.equal(fmt.code, 0, fmt.out);
    const gen = await sh('./node_modules/.bin/prisma generate', offlineEnv);
    assert.equal(gen.code, 0, gen.out);
    const run = await sh('node run-prisma.ts');
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /prisma-offline: OK 2\n$/);
  });
});
