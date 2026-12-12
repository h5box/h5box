#!/usr/bin/env node
// Downloads and verifies the h5box-apps release bundle (h5box-apps-<v>.tar.xz from v0.11.0, .tar.gz before) with
// double SHA-256 verification:
//   1. Archive SHA-256 against bench/apps.lock.json (and release SHA256SUMS when verifying/overriding tag).
//   2. Every file inside the unpacked bundle against its internal SHA256SUMS.
// Unpacks apps/ into demo/apps/ and optionally rebuilds node.jsexe via scripts/regress-node.ts
// when src/nodejs/ (or NODE_INPUTS) differs from the bundle.
//
// Usage:
//   node bench/ci/fetch-apps.mjs [--lock bench/apps.lock.json] [--tag v0.10.0]
//     [--dest demo/apps] [--cache bench/.cache/apps] [--local-archive <path>]
//     [--verify-release-sums] [--rebuild-node auto|always|never] [--meta-out <path>]

import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { NODE_BUILD, NODE_INPUTS, nodeKey } from '../../scripts/regress-node.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function sha256File(filePath) {
  const hash = createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1 << 20);
  try {
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      hash.update(n === buf.length ? buf : buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function parseSha256Sums(text) {
  const map = new Map();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^([0-9a-fA-F]{64})\s+[* ]?(.+)$/.exec(line);
    if (!m) throw new Error(`malformed SHA256SUMS line: ${line}`);
    const rel = m[2].trim().replace(/^\.\//, '');
    if (rel.startsWith('/') || rel.split('/').includes('..')) {
      throw new Error(`unsafe path in SHA256SUMS: ${rel}`);
    }
    map.set(rel, m[1].toLowerCase());
  }
  return map;
}

async function fetchText(url) {
  const res = await fetch(url, { redirect: 'follow' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`GET ${url}: HTTP ${res.status}`);
  return await res.text();
}

function downloadFile(url, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  try {
    execFileSync('curl', ['-fsSL', '--retry', '3', '--retry-delay', '2', '-o', tmp, url], { stdio: ['ignore', 'ignore', 'inherit'] });
    fs.renameSync(tmp, dest);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function walkFiles(dir, prefix = '') {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    if (ent.isDirectory()) out.push(...walkFiles(path.join(dir, ent.name), rel));
    else if (ent.isFile()) out.push(rel);
  }
  return out;
}

function findBundleRoot(stageDir) {
  if (fs.existsSync(path.join(stageDir, 'SHA256SUMS')) && fs.existsSync(path.join(stageDir, 'apps'))) return stageDir;
  for (const ent of fs.readdirSync(stageDir, { withFileTypes: true })) {
    if (!ent.isDirectory()) continue;
    const cand = path.join(stageDir, ent.name);
    if (fs.existsSync(path.join(cand, 'SHA256SUMS')) && fs.existsSync(path.join(cand, 'apps'))) return cand;
  }
  throw new Error(`unpacked archive missing SHA256SUMS and apps/ directory`);
}

function shouldRebuildNode(mode, dest, appsTag) {
  if (mode === 'never') return false;
  if (mode === 'always') return true;
  if (!fs.existsSync(path.join(dest, 'node.jsexe'))) return true;
  if (!fs.existsSync(path.join(dest, 'node-native.wasmlib'))) return false;
  // Check git diff between appsTag and HEAD on NODE_INPUTS when the tag is available locally.
  const hasTag = spawnSync('git', ['-C', ROOT, 'rev-parse', '--verify', '--quiet', `${appsTag}^{commit}`], { stdio: 'ignore' });
  if (hasTag.status === 0) {
    const diff = spawnSync('git', ['-C', ROOT, 'diff', '--quiet', `${appsTag}..HEAD`, '--', ...NODE_INPUTS], { stdio: 'ignore' });
    return diff.status === 1;
  }
  // Shallow clone without tag: rebuild if commit is not tagged with appsTag.
  const exact = spawnSync('git', ['-C', ROOT, 'describe', '--tags', '--exact-match', 'HEAD'], { encoding: 'utf8' });
  if (exact.status === 0 && exact.stdout.trim() === appsTag) return false;
  return true;
}

export async function fetchApps(opts) {
  const lockPath = path.resolve(ROOT, opts.lock);
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  if (!lock.repo || !lock.tag || !lock.asset || !/^[0-9a-f]{64}$/i.test(lock.sha256 || '')) {
    throw new Error(`invalid lockfile ${lockPath}: expected repo, tag, asset, and 64-hex sha256`);
  }

  let repo = lock.repo;
  let tag = lock.tag;
  let asset = lock.asset;
  let expectedSha = lock.sha256.toLowerCase();
  let releaseSumsVerified = false;

  const requestedTag = opts.tag?.trim();
  if (requestedTag && requestedTag !== lock.tag) {
    const ver = requestedTag.replace(/^v/, '');
    const sumsUrl = `https://github.com/${repo}/releases/download/${requestedTag}/SHA256SUMS`;
    const sumsText = await fetchText(sumsUrl);
    if (sumsText) {
      const sums = parseSha256Sums(sumsText);
      const candAsset = [`h5box-apps-${ver}.tar.xz`, `h5box-apps-${ver}.tar.gz`].find((name) => sums.has(name)) ?? `h5box-apps-${ver}.tar.xz`;
      const found = sums.get(candAsset);
      if (found) {
        tag = requestedTag;
        asset = candAsset;
        expectedSha = found;
        releaseSumsVerified = true;
        console.log(`fetch-apps: using release ${tag} asset ${asset} from SHA256SUMS`);
      } else {
        console.log(`fetch-apps: release ${requestedTag} has no ${candAsset}; falling back to pinned ${lock.tag}`);
      }
    } else {
      console.log(`fetch-apps: release ${requestedTag} has no SHA256SUMS; falling back to pinned ${lock.tag}`);
    }
  } else if (opts.verifyReleaseSums && !opts.localArchive) {
    const sumsUrl = `https://github.com/${repo}/releases/download/${tag}/SHA256SUMS`;
    const sumsText = await fetchText(sumsUrl);
    if (!sumsText) throw new Error(`missing release SHA256SUMS at ${sumsUrl}`);
    const sums = parseSha256Sums(sumsText);
    const releaseSha = sums.get(asset);
    if (!releaseSha) throw new Error(`release SHA256SUMS at ${sumsUrl} does not list ${asset}`);
    if (releaseSha !== expectedSha) {
      throw new Error(`SHA-256 conflict for ${asset}: lockfile=${expectedSha}, release SHA256SUMS=${releaseSha}`);
    }
    releaseSumsVerified = true;
  }

  let archivePath;
  let downloaded = false;
  if (opts.localArchive) {
    archivePath = path.resolve(opts.localArchive);
    if (!fs.existsSync(archivePath)) throw new Error(`local archive not found: ${archivePath}`);
  } else {
    const cacheDir = path.resolve(ROOT, opts.cache);
    archivePath = path.join(cacheDir, `${tag}-${asset}`);
    const url = `https://github.com/${repo}/releases/download/${tag}/${asset}`;
    if (fs.existsSync(archivePath)) {
      const cachedSha = sha256File(archivePath);
      if (cachedSha !== expectedSha) {
        console.warn(`fetch-apps: cached ${archivePath} sha256 mismatch, re-downloading`);
        fs.rmSync(archivePath, { force: true });
      }
    }
    if (!fs.existsSync(archivePath)) {
      console.log(`fetch-apps: downloading ${url}`);
      downloadFile(url, archivePath);
      downloaded = true;
    }
  }

  // Verification 1: Outer archive SHA-256.
  const actualSha = sha256File(archivePath);
  if (actualSha !== expectedSha) {
    if (downloaded) fs.rmSync(archivePath, { force: true });
    throw new Error(`archive SHA-256 mismatch for ${asset}: got ${actualSha}, expected ${expectedSha}`);
  }
  console.log(`fetch-apps: archive sha256 verified (${actualSha})`);

  // Verification 2: Extract to temp dir and verify every file listed in internal SHA256SUMS.
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-apps-verify-'));
  try {
    // -xf: GNU tar and bsdtar tell .tar.xz from .tar.gz by its bytes.
    execFileSync('tar', ['-xf', archivePath, '-C', stage], { stdio: ['ignore', 'ignore', 'inherit'] });
    const bundleRoot = findBundleRoot(stage);
    const innerSums = parseSha256Sums(fs.readFileSync(path.join(bundleRoot, 'SHA256SUMS'), 'utf8'));
    if (innerSums.size === 0) throw new Error('internal SHA256SUMS is empty');

    for (const [rel, want] of innerSums) {
      const full = path.join(bundleRoot, rel);
      if (!fs.existsSync(full)) throw new Error(`missing file listed in internal SHA256SUMS: ${rel}`);
      const got = sha256File(full);
      if (got !== want) throw new Error(`internal SHA-256 mismatch for ${rel}: got ${got}, expected ${want}`);
    }
    // Also verify every file under apps/ is accounted for in SHA256SUMS.
    const appsSrc = path.join(bundleRoot, 'apps');
    const appsFiles = walkFiles(appsSrc);
    for (const rel of appsFiles) {
      if (!innerSums.has(`apps/${rel}`)) throw new Error(`unlisted file in apps/: ${rel}`);
    }
    console.log(`fetch-apps: internal SHA256SUMS verified (${innerSums.size} files, ${appsFiles.length} under apps/)`);

    const dest = path.resolve(ROOT, opts.dest);
    const destTmp = `${dest}.staging-${process.pid}`;
    fs.rmSync(destTmp, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(appsSrc, destTmp, { recursive: true, verbatimSymlinks: true });
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(destTmp, dest);

    const rebuildMode = opts.rebuildNode ?? 'auto';
    let nodeRebuilt = false;
    if (shouldRebuildNode(rebuildMode, dest, tag)) {
      console.log(`fetch-apps: rebuilding demo/apps/node.jsexe (mode=${rebuildMode})`);
      execFileSync(NODE_BUILD[0], NODE_BUILD.slice(1), { cwd: ROOT, stdio: 'inherit' });
      nodeRebuilt = true;
    }

    const meta = {
      repo,
      tag,
      asset,
      sha256: actualSha,
      releaseSumsVerified,
      innerVerifiedFiles: innerSums.size,
      nodeRebuilt,
      nodeKey: nodeKey(ROOT, dest, process.version),
    };
    if (opts.metaOut) {
      const metaPath = path.resolve(opts.metaOut);
      fs.mkdirSync(path.dirname(metaPath), { recursive: true });
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n');
    }
    console.log(`fetch-apps: ready in ${path.relative(ROOT, dest) || dest} (tag=${tag}, nodeRebuilt=${nodeRebuilt})`);
    return meta;
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      lock: { type: 'string', default: 'bench/apps.lock.json' },
      tag: { type: 'string', default: '' },
      dest: { type: 'string', default: 'demo/apps' },
      cache: { type: 'string', default: 'bench/.cache/apps' },
      'local-archive': { type: 'string', default: '' },
      'verify-release-sums': { type: 'boolean', default: false },
      'rebuild-node': { type: 'string', default: 'auto' },
      'meta-out': { type: 'string', default: '' },
    },
  });
  await fetchApps({
    lock: values.lock,
    tag: values.tag,
    dest: values.dest,
    cache: values.cache,
    localArchive: values['local-archive'],
    verifyReleaseSums: values['verify-release-sums'],
    rebuildNode: values['rebuild-node'],
    metaOut: values['meta-out'],
  });
}
