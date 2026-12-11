// The public benchmark's catalog rules (bench/ci/, docs/bench-ci.md): a workload whose amount of work changed has a
// new id and a WORKLOAD_REVISIONS entry, and the ARM64 showcase never reaches a category summary, a history metric
// or a badge.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';

interface Workload {
  id: string;
  category: string;
  workloadVersion?: number;
  supersedes?: string;
}
interface Entry {
  id: string;
  noisy: boolean;
}
interface Showcase {
  ranked: false;
  items: Entry[];
}

const workloads = (await import(new URL('../../bench/ci/workloads.mjs', import.meta.url).href)) as {
  WORKLOADS: Workload[];
  CATEGORIES: { id: string }[];
  ARM64_SHOWCASE: Workload[];
  WORKLOAD_REVISIONS: Record<string, { to: string | null }>;
};
const stats = (await import(new URL('../../bench/ci/stats.mjs', import.meta.url).href)) as {
  buildBenchmarkEntry(o: { id: string; h5boxSamples: number[]; nativeSamples: number[]; check: string }): Entry;
  buildSummary(benchmarks: Entry[]): unknown;
  takeShowcase(benchmarks: Entry[]): Showcase | null;
  validateRunData(data: unknown): string[];
};
const { publishSite } = (await import(new URL('../../bench/ci/publish.mjs', import.meta.url).href)) as {
  publishSite(o: { siteDir: string; runFiles: string[]; arm64RunFile: string; repo: string }): { badges: Record<string, unknown> };
};

const ids = (list: { id: string }[]) => list.map((w) => w.id);

describe('bench/ci workload catalog', () => {
  it('gives a re-measured workload a new id, its version and a revision entry', () => {
    const catalog = new Set(ids(workloads.WORKLOADS));
    for (const w of workloads.WORKLOADS.filter((x) => x.supersedes)) {
      assert.ok((w.workloadVersion ?? 0) >= 2, `${w.id}: workloadVersion`);
      assert.equal(workloads.WORKLOAD_REVISIONS[w.supersedes as string]?.to, w.id, `${w.supersedes} -> ${w.id} in WORKLOAD_REVISIONS`);
    }
    for (const [old, rev] of Object.entries(workloads.WORKLOAD_REVISIONS)) {
      assert.ok(!catalog.has(old), `${old} left the catalog`);
      assert.ok(rev.to === null || catalog.has(rev.to), `${old} -> ${rev.to}`);
    }
  });

  it('keeps the ARM64 showcase apart from the ranked workloads and categories', () => {
    const catalog = new Set(ids(workloads.WORKLOADS));
    const categories = new Set(ids(workloads.CATEGORIES));
    for (const w of workloads.ARM64_SHOWCASE) {
      assert.ok(!catalog.has(w.id), w.id);
      assert.ok(!categories.has(w.category), w.category);
    }
  });
});

describe('the ARM64 showcase', () => {
  // Steady samples for ranked items; wide ones for the showcase, so a leak would flip `noisy` and move a geomean too.
  const entry = (id: string, native: number[], h5box: number[]) => stats.buildBenchmarkEntry({ id, h5boxSamples: h5box, nativeSamples: native, check: 'ok' });
  const steady = (ms: number) => [0, 1, 2, 3, 4].map((i) => ms + i);
  const ranked = () => ['kernels/sha256', 'tools/gzip', 'tools/sed-3x', 'kernel/read-256m-4x'].map((id) => entry(id, steady(100), steady(300)));
  const showcase = () => ids(workloads.ARM64_SHOWCASE).map((id) => entry(id, [100, 300, 100, 300, 200], steady(900)));
  const run = (mode: 'wasm' | 'arm64', benchmarks: Entry[], extra: object = {}) => ({
    schemaVersion: 1,
    run: { id: '1', browser: 'chromium', mode, scale: 'full', trigger: 'local', commit: 'a'.repeat(40), commitShort: 'aaaaaaaa', timestampUtc: '2026-12-11T00:00:00.000Z' },
    env: { cpuModel: 'test', cpuCores: 4, memGB: 16 },
    summary: stats.buildSummary(benchmarks),
    benchmarks,
    problems: [],
    ...extra,
  });

  it('is taken out of the benchmarks before the summary', () => {
    const all = [...ranked(), ...showcase()];
    const taken = stats.takeShowcase(all);
    assert.deepEqual(ids(all), ids(ranked()));
    assert.deepEqual(taken && { ranked: taken.ranked, items: ids(taken.items) }, { ranked: false, items: ids(workloads.ARM64_SHOWCASE) });
    assert.ok(taken?.items.every((b) => b.noisy));
    assert.deepEqual(stats.buildSummary(all), stats.buildSummary(ranked()));
    assert.equal(stats.takeShowcase(ranked()), null);
  });

  it('is refused among the ranked benchmarks and outside an arm64 run', () => {
    const own = stats.takeShowcase(showcase());
    assert.deepEqual(stats.validateRunData(run('arm64', ranked(), { showcase: own })), []);
    assert.match(stats.validateRunData(run('arm64', [...ranked(), ...showcase()])).join('\n'), /showcase\/sha256sum among the ranked benchmarks/);
    assert.match(stats.validateRunData(run('wasm', ranked(), { showcase: own })).join('\n'), /showcase section outside an arm64 run/);
  });

  it('leaves history.json and the badges as they are without it', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'h5box-bench-ci-'));
    try {
      const write = (name: string, data: unknown) => {
        const file = path.join(tmp, name);
        fs.writeFileSync(file, JSON.stringify(data));
        return file;
      };
      const chromium = write('1-chromium.json', run('wasm', ranked()));
      const site = (name: string, arm: unknown) => {
        const siteDir = path.join(tmp, name);
        const { badges } = publishSite({ siteDir, runFiles: [chromium], arm64RunFile: write(`${name}-arm64.json`, arm), repo: 'h5box/h5box' });
        const { entries } = JSON.parse(fs.readFileSync(path.join(siteDir, 'data/history.json'), 'utf8'));
        const { summary, metrics, noisy } = entries[0].arm64;
        return { badges, browsers: entries[0].browsers, summary, metrics, noisy };
      };
      const without = site('without', run('arm64', ranked()));
      const withShowcase = site('with', run('arm64', ranked(), { showcase: stats.takeShowcase(showcase()) }));
      assert.deepEqual(withShowcase, without);
      assert.deepEqual(Object.keys(without.metrics), ids(ranked()));
      assert.equal(without.noisy, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
