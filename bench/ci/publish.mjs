#!/usr/bin/env node
// Merges verified benchmark run JSONs into a static gh-pages directory:
//   - Gate 4 validation (problems empty, checksums ok, metadata matches expected SHA/runId, scale=full)
//   - Byte-for-byte copy of attested <run_id>-<browser>.json into data/runs/ (never re-serialized)
//   - Updates data/history.json (Phase 4 multi-browser ready)
//   - Generates Shields.io endpoint JSONs under badges/{summary,compute,startup,desktop}.json
//   - Syncs static dashboard files from bench/site/ and the demo's tab icons, and ensures .nojekyll
//
// Usage:
//   node bench/ci/publish.mjs --site-dir <dir> --run <run.json> [--run <run2.json>]
//     [--arm64-run <arm64.json>] [--arm64-status failed:https://...] [--tolerant-arm64]
//     [--browser-status firefox=failed:https://...] [--template-dir bench/site]
//     [--optional-run <firefox.json>]   (a parallel browser whose rejection only marks it failed)
//     [--expected-sha <sha>] [--expected-run-id <id>] [--repo h5box/h5box] [--allow-small]

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { SCHEMA_VERSION, validateRunData } from './stats.mjs';
import { WORKLOAD_REVISIONS } from './workloads.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_TEMPLATE_DIR = path.resolve(HERE, '../site');
// Browser tab icons, shared with the demo site (demo/).
const ICON_DIR = path.resolve(HERE, '../../demo');
const SITE_ICONS = ['favicon.ico', 'favicon.svg', 'apple-touch-icon.png'];
const BROWSER_ORDER = ['chromium', 'firefox', 'node'];

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

// The dashboard's own domain (gh-pages CNAME); other repositories (forks) publish to their github.io address.
const SITE_DOMAIN = 'bench.h5box.dev';

function defaultSiteUrl(repo) {
  const [owner, name] = String(repo || 'h5box/h5box').split('/');
  if (!owner || !name || `${owner}/${name}` === 'h5box/h5box') return `https://${SITE_DOMAIN}/`;
  return `https://${owner}.github.io/${name}/`;
}

function pctColor(pct) {
  if (typeof pct !== 'number' || !Number.isFinite(pct)) return '9f9f9f';
  if (pct >= 50) return '2ea043';
  if (pct >= 35) return '97ca00';
  if (pct >= 20) return 'dfb317';
  return 'e05d44';
}

function compactMetrics(benchmarks) {
  const out = {};
  for (const b of benchmarks) {
    out[b.id] = {
      h5boxMs: b.h5box.median,
      p25Ms: b.h5box.p25,
      p75Ms: b.h5box.p75,
      nativeMs: b.native?.median ?? null,
      pct: b.paired?.pctOfNative?.median ?? null,
      p25Pct: b.paired?.pctOfNative?.p25 ?? null,
      p75Pct: b.paired?.pctOfNative?.p75 ?? null,
      slowdown: b.paired?.slowdown?.median ?? null,
      noisy: Boolean(b.noisy),
      throughputMiBs: b.h5box.throughputMiBs ?? null,
      transferKiB: b.h5box.transfer?.totalKiB ?? null,
    };
  }
  return out;
}

function parseBrowserStatus(spec) {
  const eq = spec.indexOf('=');
  if (eq <= 0) throw new Error(`invalid --browser-status "${spec}" (expected browser=status[:runUrl])`);
  const browser = spec.slice(0, eq);
  const rest = spec.slice(eq + 1);
  const colon = rest.indexOf(':');
  const status = colon >= 0 ? rest.slice(0, colon) : rest;
  const runUrl = colon >= 0 ? rest.slice(colon + 1) : null;
  return { browser, status, runUrl };
}

function parseStatusSpec(spec, flagName) {
  const colon = spec.indexOf(':');
  const status = colon >= 0 ? spec.slice(0, colon) : spec;
  const runUrl = colon >= 0 ? spec.slice(colon + 1) : null;
  if (!status) throw new Error(`invalid ${flagName} "${spec}" (expected status[:runUrl])`);
  return { status, runUrl };
}

function compactMemoryOrder(mo) {
  if (!mo || typeof mo !== 'object') return null;
  return {
    passed: Boolean(mo.passed),
    expectedSpin: mo.expectedSpin ?? 80000,
    roundsPerCase: mo.roundsPerCase ?? 200000,
    totals: mo.totals ?? null,
    runs: Array.isArray(mo.runs)
      ? mo.runs.map((r) => ({
          host: r.host,
          engine: r.engine,
          rounds: r.rounds,
          passedRounds: r.passedRounds,
          failedRounds: r.failedRounds,
          passed: Boolean(r.passed),
          durationSec: r.durationSec ?? null,
          totals: r.totals ?? null,
        }))
      : [],
  };
}

// ARM64 lane: compact forms of the optional same-host Wasm column and translation MIPS (absent in older runs).
function compactWasmKernels(wk) {
  if (!wk || typeof wk !== 'object' || !Array.isArray(wk.benchmarks)) return null;
  return { summary: wk.summary ?? null, metrics: compactMetrics(wk.benchmarks) };
}

function compactTranslationMips(tm) {
  if (!tm || typeof tm !== 'object' || !Array.isArray(tm.items)) return null;
  return {
    host: tm.host ?? null,
    items: Object.fromEntries(
      tm.items.map((it) => [
        it.name,
        { mips: it.mips?.median ?? null, p25: it.mips?.p25 ?? null, p75: it.mips?.p75 ?? null, insnsPerRun: it.insnsPerRun ?? null, translatedPct: it.translatedPct ?? null },
      ]),
    ),
  };
}

function buildBadges(latestEntry, primaryBrowser) {
  const b = latestEntry?.browsers?.[primaryBrowser];
  const cats = b?.summary?.categories ?? {};
  const kernels = cats.kernels;
  const startup = cats.startup;
  const desktop = cats.desktop;

  const summaryParts = [];
  if (kernels?.geomeanPctOfNative != null) {
    summaryParts.push(`Wasm ${Math.round(kernels.geomeanPctOfNative)}% native`);
  }
  const bootMs = startup?.bootPromptColdMs ?? startup?.bootReadyColdMs ?? null;
  if (bootMs != null) {
    summaryParts.push(`boot ${Math.round(bootMs)}ms`);
  } else if (cats.tools?.geomeanPctOfNative != null) {
    summaryParts.push(`CLI ${Math.round(cats.tools.geomeanPctOfNative)}%`);
  }

  const badges = {
    'summary.json': {
      schemaVersion: 1,
      label: 'bench',
      message: summaryParts.length ? summaryParts.join(' · ') : 'verified',
      color: pctColor(kernels?.geomeanPctOfNative),
    },
    'compute.json': {
      schemaVersion: 1,
      label: 'wasm compute',
      message:
        kernels?.geomeanPctOfNative != null
          ? `${kernels.geomeanPctOfNative.toFixed(1)}% native (${kernels.geomeanSlowdown.toFixed(2)}×)`
          : 'n/a',
      color: pctColor(kernels?.geomeanPctOfNative),
    },
    'startup.json': {
      schemaVersion: 1,
      label: 'cold boot',
      message:
        startup?.bootReadyColdMs != null && startup?.bootPromptColdMs != null
          ? `${Math.round(startup.bootReadyColdMs)}ms ready · ${Math.round(startup.bootPromptColdMs)}ms shell`
          : startup?.bootReadyColdMs != null
            ? `${Math.round(startup.bootReadyColdMs)}ms ready`
            : 'n/a',
      color: startup?.bootReadyColdMs != null ? '007ec6' : '9f9f9f',
    },
    'desktop.json': {
      schemaVersion: 1,
      label: 'desktop cold',
      message:
        desktop?.desktopReadyColdMs != null && desktop?.splashGoneColdMs != null
          ? `${Math.round(desktop.desktopReadyColdMs)}ms ready · ${Math.round(desktop.splashGoneColdMs)}ms paint`
          : desktop?.desktopReadyColdMs != null
            ? `${Math.round(desktop.desktopReadyColdMs)}ms ready`
            : 'n/a',
      color: desktop?.desktopReadyColdMs != null ? '007ec6' : '9f9f9f',
    },
  };
  return badges;
}

/**
 * Parallel browser runs (Firefox) that must never block the primary scoreboard: each one is validated like --run,
 * and a rejected one becomes a "<browser>=failed:<runUrl>" status instead of an error.
 */
function loadOptionalRuns(files, primary, { allowSmall, expectedSha, expectedRunId }) {
  const loaded = [];
  const statuses = [];
  const primaryBrowsers = new Set(primary.map((p) => p.data.run.browser));
  const runUrl = primary[0]?.data?.run?.runUrl || '';
  for (const rf of files) {
    const absRun = path.resolve(rf);
    const guess = /-([a-z0-9]+)\.json$/i.exec(absRun)?.[1] ?? 'firefox';
    try {
      const rawBuf = fs.readFileSync(absRun);
      const data = JSON.parse(rawBuf.toString('utf8'));
      const errs = validateRunData(data, { requireFull: !allowSmall, expectedSha, expectedRunId });
      if (data.run?.mode && data.run.mode !== 'wasm') errs.push(`expected run.mode="wasm" (got "${data.run.mode}")`);
      if (primaryBrowsers.has(data.run?.browser)) errs.push(`browser "${data.run.browser}" is already given by --run`);
      if (errs.length) throw new Error(errs.join('; '));
      loaded.push({ absRun, rawBuf, sha256: sha256Buffer(rawBuf), data });
    } catch (err) {
      console.warn(`publish: optional run ${absRun} rejected (primary publish continues): ${err.message}`);
      statuses.push(runUrl ? `${guess}=failed:${runUrl}` : `${guess}=failed`);
    }
  }
  return { loaded, statuses };
}

export function publishSite({
  siteDir,
  templateDir = DEFAULT_TEMPLATE_DIR,
  runFiles = [],
  arm64RunFile = null,
  arm64Status = null,
  tolerantArm64 = false,
  browserStatuses = [],
  optionalRunFiles = [],
  expectedSha = null,
  expectedRunId = null,
  repo = null,
  siteUrl = null,
  allowSmall = false,
}) {
  if (!runFiles.length) throw new Error('at least one --run <file.json> is required');
  const absSite = path.resolve(siteDir);
  const absTemplate = path.resolve(templateDir);

  // Step 1: Parse and strictly validate every input run BEFORE writing anything.
  const loaded = [];
  for (const rf of runFiles) {
    const absRun = path.resolve(rf);
    const rawBuf = fs.readFileSync(absRun);
    const sha256 = sha256Buffer(rawBuf);
    const data = JSON.parse(rawBuf.toString('utf8'));
    const errs = validateRunData(data, {
      requireFull: !allowSmall,
      expectedSha,
      expectedRunId,
    });
    if (errs.length) {
      throw new Error(`validation failed for ${absRun}:\n  - ${errs.join('\n  - ')}`);
    }
    loaded.push({ absRun, rawBuf, sha256, data });
  }

  const optional = loadOptionalRuns(optionalRunFiles, loaded, { allowSmall, expectedSha, expectedRunId });
  loaded.push(...optional.loaded);
  browserStatuses = [...browserStatuses, ...optional.statuses];

  let loadedArm64 = null;
  let fallbackArm64Status = arm64Status;
  if (arm64RunFile) {
    try {
      const absArm = path.resolve(arm64RunFile);
      const rawBuf = fs.readFileSync(absArm);
      const sha256 = sha256Buffer(rawBuf);
      const data = JSON.parse(rawBuf.toString('utf8'));
      const errs = validateRunData(data, {
        requireFull: !allowSmall,
        expectedSha,
        expectedRunId,
      });
      if (data.run?.mode !== 'arm64') {
        errs.push(`expected run.mode="arm64" for --arm64-run (got "${data.run?.mode ?? ''}")`);
      }
      if (errs.length) {
        throw new Error(`validation failed for ${absArm}:\n  - ${errs.join('\n  - ')}`);
      }
      loadedArm64 = { absRun: absArm, rawBuf, sha256, data };
    } catch (err) {
      if (!tolerantArm64) throw err;
      console.warn(`publish: arm64 run rejected under --tolerant-arm64 (x86 publish continues): ${err.message}`);
      if (!fallbackArm64Status) {
        const primaryUrl = loaded[0]?.data?.run?.runUrl || '';
        fallbackArm64Status = primaryUrl ? `failed:${primaryUrl}` : 'failed';
      }
    }
  }

  // Step 2: Prepare output directories and sync static site template files.
  const runsDir = path.join(absSite, 'data/runs');
  const badgesDir = path.join(absSite, 'badges');
  fs.mkdirSync(runsDir, { recursive: true });
  fs.mkdirSync(badgesDir, { recursive: true });
  fs.writeFileSync(path.join(absSite, '.nojekyll'), '');

  if (fs.existsSync(absTemplate)) {
    for (const ent of fs.readdirSync(absTemplate, { withFileTypes: true })) {
      const src = path.join(absTemplate, ent.name);
      const dst = path.join(absSite, ent.name);
      fs.cpSync(src, dst, { recursive: true, force: true });
    }
  }
  for (const name of SITE_ICONS) fs.copyFileSync(path.join(ICON_DIR, name), path.join(absSite, name));

  // Step 3: Load existing history.json if present.
  const historyPath = path.join(absSite, 'data/history.json');
  const repoName = repo || loaded[0].data.run.repository || 'h5box/h5box';
  const resolvedSiteUrl = (siteUrl || defaultSiteUrl(repoName)).replace(/\/?$/, '/');
  // Keep the custom domain: GitHub Pages serves the branch's CNAME file, and a publish must never drop it.
  const siteHost = new URL(resolvedSiteUrl).hostname;
  if (!siteHost.endsWith('.github.io')) fs.writeFileSync(path.join(absSite, 'CNAME'), `${siteHost}\n`);
  let history = {
    schemaVersion: SCHEMA_VERSION,
    repository: repoName,
    siteUrl: resolvedSiteUrl,
    updatedAt: new Date().toISOString(),
    availableBrowsers: [],
    latest: {},
    entries: [],
  };
  if (fs.existsSync(historyPath)) {
    const prev = JSON.parse(fs.readFileSync(historyPath, 'utf8'));
    if (prev && Array.isArray(prev.entries)) {
      history = { ...history, ...prev, repository: repoName, siteUrl: resolvedSiteUrl };
    }
  }

  const byRunId = new Map(history.entries.map((e) => [String(e.runId), e]));

  // Step 4: Copy each validated run JSON BYTE-FOR-BYTE and merge into history.
  for (const item of loaded) {
    const { data, absRun, sha256 } = item;
    const runId = String(data.run.id);
    const browser = data.run.browser;
    const relFile = `data/runs/${runId}-${browser}.json`;
    const dstPath = path.join(absSite, relFile);

    // Byte-for-byte copy preserving Sigstore attestation digest.
    fs.copyFileSync(absRun, dstPath);
    const verifySha = sha256Buffer(fs.readFileSync(dstPath));
    if (verifySha !== sha256) {
      throw new Error(`byte-for-byte copy mismatch for ${relFile}: ${verifySha} !== ${sha256}`);
    }

    let entry = byRunId.get(runId);
    if (!entry) {
      entry = {
        runId,
        timestampUtc: data.run.timestampUtc,
        trigger: data.run.trigger,
        tag: data.run.tag ?? null,
        commit: data.run.commit,
        commitShort: data.run.commitShort || data.run.commit.slice(0, 8),
        runUrl: data.run.runUrl ?? null,
        workflowRef: data.run.workflowRef || `${repoName}/.github/workflows/bench.yml`,
        appsTag: data.env.appsTag ?? null,
        appsSha256: data.env.appsSha256 ?? null,
        scale: data.run.scale,
        browsers: {},
      };
      byRunId.set(runId, entry);
    }

    const anyNoisy = Boolean(data.env.cpuStealNoisy) || data.benchmarks.some((b) => b.noisy);
    entry.browsers[browser] = {
      status: 'ok',
      file: relFile,
      sha256,
      attestationUrl: `https://github.com/${repoName}/attestations`,
      runUrl: data.run.runUrl ?? entry.runUrl ?? null,
      durationSec: data.run.durationSec ?? null,
      cpuModel: data.env.cpuModel,
      cpuCores: data.env.cpuCores,
      memGB: data.env.memGB,
      cpuStealPct: data.env.cpuStealPct ?? null,
      cpuStealNoisy: Boolean(data.env.cpuStealNoisy),
      noisy: anyNoisy,
      browserVersion: data.env.browserVersion ?? null,
      nodeHost: data.env.nodeHost ?? null,
      nativeKernelsWallMs: data.summary.nativeKernelsWallMs ?? null,
      summary: data.summary,
      metrics: compactMetrics(data.benchmarks),
    };
  }

  // Step 4b: Copy optional experimental ARM64 run JSON BYTE-FOR-BYTE and attach to history entry.
  if (loadedArm64) {
    const { data, absRun, sha256 } = loadedArm64;
    const runId = String(data.run.id);
    const relFile = `data/runs/${runId}-arm64.json`;
    const dstPath = path.join(absSite, relFile);

    fs.copyFileSync(absRun, dstPath);
    const verifySha = sha256Buffer(fs.readFileSync(dstPath));
    if (verifySha !== sha256) {
      throw new Error(`byte-for-byte copy mismatch for ${relFile}: ${verifySha} !== ${sha256}`);
    }

    const entry = byRunId.get(runId) ?? byRunId.get(String(loaded[0].data.run.id));
    if (entry) {
      const anyNoisy = Boolean(data.env.cpuStealNoisy) || data.benchmarks.some((b) => b.noisy);
      entry.arm64 = {
        status: 'ok',
        browser: data.run.browser,
        file: relFile,
        sha256,
        attestationUrl: `https://github.com/${repoName}/attestations`,
        runUrl: data.run.runUrl ?? entry.runUrl ?? null,
        durationSec: data.run.durationSec ?? null,
        cpuModel: data.env.cpuModel,
        cpuCores: data.env.cpuCores,
        memGB: data.env.memGB,
        arch: data.env.arch ?? data.run.arch ?? null,
        os: data.env.os ?? null,
        kernel: data.env.kernel ?? null,
        cpuStealPct: data.env.cpuStealPct ?? null,
        cpuStealNoisy: Boolean(data.env.cpuStealNoisy),
        noisy: anyNoisy,
        browserVersion: data.env.browserVersion ?? null,
        nodeHost: data.env.nodeHost ?? null,
        nativeKernelsWallMs: data.summary.nativeKernelsWallMs ?? null,
        summary: data.summary,
        skippedCount: Array.isArray(data.skipped) ? data.skipped.length : 0,
        memoryOrder: compactMemoryOrder(data.memoryOrder),
        metrics: compactMetrics(data.benchmarks),
        ...(data.wasmKernels ? { wasmKernels: compactWasmKernels(data.wasmKernels) } : {}),
        ...(data.translationMips ? { translationMips: compactTranslationMips(data.translationMips) } : {}),
      };
    }
  } else if (fallbackArm64Status && loaded.length) {
    const primaryRunId = String(loaded[0].data.run.id);
    const entry = byRunId.get(primaryRunId);
    if (entry && !entry.arm64) {
      const { status, runUrl } = parseStatusSpec(fallbackArm64Status, '--arm64-status');
      entry.arm64 = { status, runUrl, file: null, sha256: null };
    }
  }

  // Optional Phase 4 tolerant browser-failure statuses (e.g. firefox=failed:<runUrl>).
  if (browserStatuses.length && loaded.length) {
    const primaryRunId = String(loaded[0].data.run.id);
    const entry = byRunId.get(primaryRunId);
    if (entry) {
      for (const spec of browserStatuses) {
        const { browser, status, runUrl } = parseBrowserStatus(spec);
        if (!entry.browsers[browser]) {
          entry.browsers[browser] = { status, runUrl, file: null, sha256: null };
        }
      }
    }
  }

  // Sort history chronologically ascending.
  const entries = [...byRunId.values()].sort((a, b) => (a.timestampUtc < b.timestampUtc ? -1 : a.timestampUtc > b.timestampUtc ? 1 : 0));

  const browserSet = new Set();
  const latest = {};
  let latestReleaseId = null;
  let latestArm64 = null;
  for (const e of entries) {
    if (e.trigger === 'release') latestReleaseId = e.runId;
    if (e.arm64?.status === 'ok') latestArm64 = e.runId;
    for (const [br, info] of Object.entries(e.browsers || {})) {
      if (info?.status === 'ok') {
        browserSet.add(br);
        latest[br] = e.runId;
      }
    }
  }
  if (latestReleaseId) latest.release = latestReleaseId;

  const availableBrowsers = [...browserSet].sort((a, b) => {
    const ia = BROWSER_ORDER.indexOf(a);
    const ib = BROWSER_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib) || a.localeCompare(b);
  });

  history.updatedAt = new Date().toISOString();
  history.availableBrowsers = availableBrowsers;
  history.latest = latest;
  if (latestArm64) history.latestArm64 = latestArm64;
  else delete history.latestArm64;
  history.entries = entries;
  // Optional: old workload ids and what replaced them, so the dashboard can explain old runs (see workloads.mjs).
  history.workloadRevisions = WORKLOAD_REVISIONS;

  fs.writeFileSync(historyPath, JSON.stringify(history, null, 2) + '\n');

  // Step 5: Generate Shields.io endpoint badge JSONs from primary browser's latest run (x86 Wasm main track only).
  const primaryBrowser = availableBrowsers.includes('chromium') ? 'chromium' : availableBrowsers[0];
  const latestPrimary = entries.find((e) => e.runId === latest[primaryBrowser]) ?? entries.at(-1);
  const badges = buildBadges(latestPrimary, primaryBrowser);
  for (const [name, obj] of Object.entries(badges)) {
    fs.writeFileSync(path.join(badgesDir, name), JSON.stringify(obj, null, 2) + '\n');
  }

  console.log(
    `publish: updated ${absSite} (${entries.length} history entries, browsers=[${availableBrowsers.join(',')}], primary=${primaryBrowser}, latestArm64=${latestArm64 ?? 'none'})`,
  );
  return { historyPath, entriesCount: entries.length, availableBrowsers, latestArm64, badges };
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      'site-dir': { type: 'string' },
      'template-dir': { type: 'string', default: DEFAULT_TEMPLATE_DIR },
      run: { type: 'string', multiple: true, default: [] },
      'arm64-run': { type: 'string', default: '' },
      'arm64-status': { type: 'string', default: '' },
      'tolerant-arm64': { type: 'boolean', default: false },
      'browser-status': { type: 'string', multiple: true, default: [] },
      'optional-run': { type: 'string', multiple: true, default: [] },
      'expected-sha': { type: 'string', default: '' },
      'expected-run-id': { type: 'string', default: '' },
      repo: { type: 'string', default: '' },
      'site-url': { type: 'string', default: '' },
      'allow-small': { type: 'boolean', default: false },
    },
  });
  if (!values['site-dir']) {
    console.error('usage: node bench/ci/publish.mjs --site-dir <dir> --run <run.json> [--arm64-run <arm64.json>] [...]');
    process.exit(2);
  }
  publishSite({
    siteDir: values['site-dir'],
    templateDir: values['template-dir'],
    runFiles: values.run,
    arm64RunFile: values['arm64-run'] || null,
    arm64Status: values['arm64-status'] || null,
    tolerantArm64: values['tolerant-arm64'],
    browserStatuses: values['browser-status'],
    optionalRunFiles: values['optional-run'],
    expectedSha: values['expected-sha'] || null,
    expectedRunId: values['expected-run-id'] || null,
    repo: values.repo || null,
    siteUrl: values['site-url'] || null,
    allowSmall: values['allow-small'],
  });
}
