// Interactive benchmark comparison page (demo/vulkan-bench.html):
// compares in-box ARM64 + Vulkan (ICD -> WebGPU), in-box ARM64 CPU, in-box native Wasm CPU,
// direct page WebGPU (WGSL), and page JS CPU on identical matmul (8x8) and vecadd (64) workloads.

import { boot, type H5Box, type Process } from '../src/index.ts';

type Op = 'matmul' | 'vecadd';
type PathId = 'arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'webgpu-fallback' | 'js-cpu';

interface SysrootFile {
  dst: string;
  url: string;
  mode: number;
  size?: number;
}

interface SysrootSymlink {
  dst: string;
  target: string;
}

interface SysrootManifest {
  files: SysrootFile[];
  symlinks: SysrootSymlink[];
  totalBytes?: number;
}

interface AdapterSummary {
  available: boolean;
  reason?: string;
  vendor: string;
  architecture: string;
  device: string;
  description: string;
  isFallbackAdapter: boolean | null;
  maxBufferSize?: number;
  maxStorageBufferBindingSize?: number;
  maxComputeWorkgroupsPerDimension?: number;
  maxComputeWorkgroupSizeX?: number;
}

interface BenchRow {
  key: string;
  op: Op;
  n: number;
  iters: number;
  path: PathId;
  label: string;
  fallback: boolean;
  setup_ms: number | null;
  first_ms: number | null;
  upload_ms: number | null;
  dispatch_ms: number | null;
  readback_ms: number | null;
  total_ms: number | null;
  gflops: number | null;
  ok: boolean;
  device: string;
  error?: string;
}

interface RawBenchJson {
  op: string;
  mode: string;
  n: number;
  iters: number;
  device: string;
  setup_ms: number;
  first_ms: number;
  upload_ms: number;
  dispatch_ms: number;
  readback_ms: number;
  total_ms: number;
  gflops: number;
  ok: boolean;
}

const PRESETS: Record<Op, { label: string; n: number }[]> = {
  matmul: [
    { label: '128', n: 128 },
    { label: '256', n: 256 },
    { label: '512', n: 512 },
    { label: '1024', n: 1024 },
  ],
  vecadd: [
    { label: '1M', n: 1_000_000 },
    { label: '4M', n: 4_000_000 },
    { label: '16M', n: 16_000_000 },
  ],
};

const PATH_LABELS: Record<PathId, string> = {
  'arm64-vk': 'a. 盒内 ARM64 + Vulkan',
  'arm64-cpu': 'b. 盒内 ARM64 CPU',
  webgpu: 'c. 页面直接 WebGPU',
  'webgpu-fallback': 'c. 页面直接 WebGPU (软件回退)',
  'js-cpu': 'd. 页面 JS CPU',
  'wasm-cpu': 'e. 盒内 Wasm CPU',
};

const PATH_ORDER: PathId[] = ['webgpu', 'webgpu-fallback', 'arm64-vk', 'wasm-cpu', 'arm64-cpu', 'js-cpu'];

const BUFFER_MAP_READ = 0x0001;
const BUFFER_COPY_SRC = 0x0004;
const BUFFER_COPY_DST = 0x0008;
const BUFFER_UNIFORM = 0x0040;
const BUFFER_STORAGE = 0x0080;
const MAP_READ = 0x0001;

// Exact same algorithm & workgroup size as tools/toolchain/vulkan/tests/matmul.comp (8x8).
const WGSL_MATMUL = /* wgsl */ `
struct PC {
  M: u32,
  N: u32,
  K: u32,
  _pad: u32,
};
@group(0) @binding(0) var<storage, read> a: array<f32>;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read_write> c: array<f32>;
@group(0) @binding(3) var<uniform> pc: PC;

@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>) {
  let row = gid.y;
  let col = gid.x;
  if (row >= pc.M || col >= pc.N) {
    return;
  }
  var sum: f32 = 0.0;
  for (var k: u32 = 0u; k < pc.K; k = k + 1u) {
    sum = sum + a[row * pc.K + k] * b[k * pc.N + col];
  }
  c[row * pc.N + col] = sum;
}
`;

// Exact same algorithm & workgroup size as tools/toolchain/vulkan/tests/vecadd.comp (64).
// Uses 2D dispatch fallback only when workgroups exceed maxComputeWorkgroupsPerDimension (gy == 1 -> idx == gid.x).
const WGSL_VECADD = /* wgsl */ `
@group(0) @binding(0) var<storage, read> a: array<f32>;
@group(0) @binding(1) var<storage, read> b: array<f32>;
@group(0) @binding(2) var<storage, read_write> c: array<f32>;

@compute @workgroup_size(64, 1, 1)
fn main(@builtin(global_invocation_id) gid: vec3<u32>, @builtin(num_workgroups) nwg: vec3<u32>) {
  let i = gid.y * (nwg.x * 64u) + gid.x;
  if (i < arrayLength(&c)) {
    c[i] = a[i] + b[i];
  }
}
`;

const el = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const gpuBadge = el('gpu-badge');
const gpuKv = el('gpu-kv');
const gpuWarn = el('gpu-warn');
const boxBadge = el('box-badge');
const isoVal = el('iso-val');
const bootMsEl = el('boot-ms');
const sysrootMsEl = el('sysroot-ms');
const sysrootInfoEl = el('sysroot-info');
const boxWarn = el('box-warn');
const limitWarn = el('limit-warn');
const opGroup = el('op-group');
const presetGroup = el('preset-group');
const itersInput = el<HTMLInputElement>('iters-input');
const fallbackToggle = el<HTMLInputElement>('fallback-toggle');
const fallbackStatus = el('fallback-status');
const runStatus = el('run-status');
const resultsBody = el('results-body');
const logEl = el('log');
const copyFeedback = el('copy-feedback');

const btnAll = el<HTMLButtonElement>('btn-all');
const btnBoot = el<HTMLButtonElement>('btn-boot');
const btnReboot = el<HTMLButtonElement>('btn-reboot');
const btnStop = el<HTMLButtonElement>('btn-stop');
const btnCopy = el<HTMLButtonElement>('btn-copy');
const btnClear = el<HTMLButtonElement>('btn-clear');
const btnClearLog = el<HTMLButtonElement>('btn-clear-log');
const btnArm64Vk = el<HTMLButtonElement>('btn-arm64-vk');
const btnArm64Cpu = el<HTMLButtonElement>('btn-arm64-cpu');
const btnWebgpu = el<HTMLButtonElement>('btn-webgpu');
const btnJsCpu = el<HTMLButtonElement>('btn-js-cpu');
const btnWasmCpu = el<HTMLButtonElement>('btn-wasm-cpu');

let currentOp: Op = 'matmul';
let currentN = 256;
let defaultAdapterInfo: AdapterSummary = {
  available: false,
  reason: '尚未检测',
  vendor: '',
  architecture: '',
  device: '',
  description: '',
  isFallbackAdapter: null,
};
let fallbackAdapterInfo: AdapterSummary = {
  available: false,
  reason: '尚未检测',
  vendor: '',
  architecture: '',
  device: '',
  description: '',
  isFallbackAdapter: null,
};

let boxInstance: H5Box | null = null;
let boxBootMs: number | null = null;
let boxSysrootMs: number | null = null;
let boxSysrootFiles = 0;
let boxSysrootSymlinks = 0;
let boxSysrootBytes = 0;
let hasWasmBench = true;
let manifestCache: SysrootManifest | null = null;

let busy = false;
let aborted = false;
let activeProc: Process | null = null;

const rows = new Map<string, BenchRow>();
const dec = new TextDecoder();

function log(msg: string): void {
  const t = (performance.now() / 1000).toFixed(2).padStart(7, ' ');
  logEl.textContent += `[${t}s] ${msg}\n`;
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(msg: string): void {
  runStatus.textContent = msg;
}

function fmtMs(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return v >= 100 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toFixed(3);
}

function fmtGflops(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return '—';
  return v >= 100 ? v.toFixed(1) : v >= 10 ? v.toFixed(2) : v.toFixed(4);
}

function fmtBytes(n: number | undefined): string {
  if (n === undefined) return '—';
  if (n >= 1024 * 1024 * 1024) return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

function fmtSize(op: Op, n: number): string {
  if (op === 'vecadd') {
    if (n % 1_000_000 === 0) return `${n / 1_000_000}M`;
    if (n % 1_048_576 === 0) return `${n / 1_048_576}Mi`;
  }
  return String(n);
}

function getIters(): number {
  const v = Math.floor(Number(itersInput.value));
  if (!Number.isFinite(v) || v < 1) return 1;
  if (v > 64) return 64;
  return v;
}

function median(vals: number[]): number {
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function fillInputs(matmul: boolean, n: number): { a: Float32Array<ArrayBuffer>; b: Float32Array<ArrayBuffer> } {
  const len = matmul ? n * n : n;
  const a = new Float32Array(new ArrayBuffer(len * 4));
  const b = new Float32Array(new ArrayBuffer(len * 4));
  for (let i = 0; i < len; i++) {
    a[i] = ((i % 7) - 3) * 0.5;
    b[i] = ((i % 5) - 2) * 0.25;
  }
  return { a, b };
}

function verifyOutputs(matmul: boolean, n: number, a: Float32Array, b: Float32Array, c: Float32Array): boolean {
  const len = matmul ? n * n : n;
  const step = Math.floor(len / 256) || 1;
  for (let idx = 0; idx < len; idx += step) {
    let want = 0;
    if (matmul) {
      const r = Math.floor(idx / n);
      const col = idx % n;
      for (let k = 0; k < n; k++) want = Math.fround(want + Math.fround(a[r * n + k] * b[k * n + col]));
    } else {
      want = Math.fround(a[idx] + b[idx]);
    }
    const got = c[idx];
    if (!Number.isFinite(got) || Math.abs(got - want) > 1e-3 * (1 + Math.abs(want))) return false;
  }
  return true;
}

function formatAdapterName(info: AdapterSummary): string {
  const parts = [info.vendor, info.architecture, info.description || info.device].filter(Boolean);
  const base = parts.length ? parts.join(' / ') : 'WebGPU adapter';
  return info.isFallbackAdapter ? `${base} (fallback)` : base;
}

async function readAdapterSummary(adapter: GPUAdapter): Promise<AdapterSummary> {
  type RawAdapterInfo = { vendor?: string; architecture?: string; device?: string; description?: string; isFallbackAdapter?: boolean };
  const raw = adapter as GPUAdapter & {
    isFallbackAdapter?: boolean;
    requestAdapterInfo?: () => Promise<RawAdapterInfo>;
  };
  let info: RawAdapterInfo | undefined = raw.info as RawAdapterInfo | undefined;
  if (!info && typeof raw.requestAdapterInfo === 'function') {
    try {
      info = await raw.requestAdapterInfo();
    } catch {
      info = undefined;
    }
  }
  const isFallback =
    typeof info?.isFallbackAdapter === 'boolean'
      ? info.isFallbackAdapter
      : typeof raw.isFallbackAdapter === 'boolean'
        ? raw.isFallbackAdapter
        : null;
  const lim = adapter.limits;
  return {
    available: true,
    vendor: info?.vendor ?? '',
    architecture: info?.architecture ?? '',
    device: info?.device ?? '',
    description: info?.description ?? '',
    isFallbackAdapter: isFallback,
    maxBufferSize: lim?.maxBufferSize,
    maxStorageBufferBindingSize: lim?.maxStorageBufferBindingSize,
    maxComputeWorkgroupsPerDimension: lim?.maxComputeWorkgroupsPerDimension,
    maxComputeWorkgroupSizeX: lim?.maxComputeWorkgroupSizeX,
  };
}

function noWebGpuReason(): string {
  if (!isSecureContext) {
    return '当前页面不是安全上下文（请使用 https:// 或 http://localhost 打开），浏览器不会暴露 navigator.gpu。';
  }
  return '当前浏览器未暴露 navigator.gpu（请使用新版 Chrome/Edge，并确认 chrome://gpu 中 WebGPU 已启用）。';
}

async function probeAdapters(): Promise<void> {
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  if (!gpu) {
    const reason = noWebGpuReason();
    defaultAdapterInfo = { available: false, reason, vendor: '', architecture: '', device: '', description: '', isFallbackAdapter: null };
    fallbackAdapterInfo = { available: false, reason, vendor: '', architecture: '', device: '', description: '', isFallbackAdapter: null };
    renderGpuInfo();
    return;
  }

  try {
    const adapter = await gpu.requestAdapter();
    if (!adapter) {
      defaultAdapterInfo = {
        available: false,
        reason: 'navigator.gpu.requestAdapter() 返回 null（驱动被屏蔽、无可用 GPU，或无头浏览器未开启 WebGPU）。',
        vendor: '',
        architecture: '',
        device: '',
        description: '',
        isFallbackAdapter: null,
      };
    } else {
      defaultAdapterInfo = await readAdapterSummary(adapter);
    }
  } catch (err) {
    defaultAdapterInfo = {
      available: false,
      reason: `requestAdapter() 异常：${String(err)}`,
      vendor: '',
      architecture: '',
      device: '',
      description: '',
      isFallbackAdapter: null,
    };
  }

  try {
    const fb = await gpu.requestAdapter({ forceFallbackAdapter: true });
    if (!fb) {
      fallbackAdapterInfo = {
        available: false,
        reason: '不可用（浏览器返回 null）',
        vendor: '',
        architecture: '',
        device: '',
        description: '',
        isFallbackAdapter: true,
      };
    } else {
      fallbackAdapterInfo = await readAdapterSummary(fb);
    }
  } catch (err) {
    fallbackAdapterInfo = {
      available: false,
      reason: `不可用（${String(err)}）`,
      vendor: '',
      architecture: '',
      device: '',
      description: '',
      isFallbackAdapter: true,
    };
  }

  renderGpuInfo();
}

function renderGpuInfo(): void {
  const d = defaultAdapterInfo;
  const rowsHtml: [string, string][] = [];
  if (!d.available) {
    gpuBadge.textContent = 'WebGPU 不可用';
    gpuBadge.dataset.tone = 'err';
    rowsHtml.push(['状态', '不可用']);
    rowsHtml.push(['原因', d.reason ?? '未知']);
    gpuWarn.hidden = false;
    gpuWarn.dataset.tone = 'err';
    gpuWarn.textContent = `未检测到 WebGPU：${d.reason ?? ''}。CPU 路径（JS CPU / 盒内 CPU）仍可正常运行。`;
  } else {
    if (d.isFallbackAdapter === true) {
      gpuBadge.textContent = '软件渲染 (fallback)';
      gpuBadge.dataset.tone = 'warn';
      gpuWarn.hidden = false;
      gpuWarn.dataset.tone = 'warn';
      gpuWarn.textContent = '当前默认适配器为软件回退（isFallbackAdapter = true），测得并非真硬件显卡速度。请在 chrome://gpu 检查 WebGPU 是否硬件加速。';
    } else if (d.isFallbackAdapter === false) {
      gpuBadge.textContent = '硬件加速 (非 fallback)';
      gpuBadge.dataset.tone = 'ok';
      gpuWarn.hidden = true;
    } else {
      gpuBadge.textContent = 'WebGPU 可用 (fallback 状态未知)';
      gpuBadge.dataset.tone = 'warn';
      gpuWarn.hidden = true;
    }
    rowsHtml.push(['vendor', d.vendor || '(空)']);
    rowsHtml.push(['architecture', d.architecture || '(空)']);
    rowsHtml.push(['description', d.description || '(空)']);
    if (d.device) rowsHtml.push(['device', d.device]);
    rowsHtml.push(['isFallbackAdapter', d.isFallbackAdapter === null ? '未知' : String(d.isFallbackAdapter)]);
    rowsHtml.push([
      '关键上限',
      `maxBuf ${fmtBytes(d.maxBufferSize)} · maxStorage ${fmtBytes(d.maxStorageBufferBindingSize)} · maxWgDim ${d.maxComputeWorkgroupsPerDimension ?? '—'} · maxWgX ${d.maxComputeWorkgroupSizeX ?? '—'}`,
    ]);
  }

  gpuKv.replaceChildren();
  for (const [k, v] of rowsHtml) {
    const dt = document.createElement('dt');
    dt.textContent = k;
    const dd = document.createElement('dd');
    dd.textContent = v;
    gpuKv.append(dt, dd);
  }

  if (fallbackAdapterInfo.available) {
    fallbackStatus.textContent = `软件回退可用：${formatAdapterName(fallbackAdapterInfo)}`;
  } else {
    fallbackStatus.textContent = `软件回退：不可用`;
  }

  updateLimitWarning();
}

function updateLimitWarning(): void {
  const maxDim = defaultAdapterInfo.maxComputeWorkgroupsPerDimension;
  if (currentOp === 'vecadd' && maxDim && Math.ceil(currentN / 64) > maxDim) {
    const need = Math.ceil(currentN / 64);
    limitWarn.hidden = false;
    limitWarn.dataset.tone = 'warn';
    limitWarn.textContent = `提示：vecadd ${fmtSize(currentOp, currentN)}（${currentN.toLocaleString()} 个 float）需要 ${need.toLocaleString()} 个 64 线程工作组，超过当前设备 maxComputeWorkgroupsPerDimension = ${maxDim.toLocaleString()}。页面直接 WebGPU 会自动切 2D dispatch（仍为 64 线程工作组）正常完成；盒内预编译 vk-bench 使用 1D dispatch，在此规模下可能被 WebGPU 校验拒绝（ok=false）。`;
  } else {
    limitWarn.hidden = true;
  }
}

function renderPresets(): void {
  const list = PRESETS[currentOp];
  if (!list.some((p) => p.n === currentN)) currentN = list[0].n;
  presetGroup.replaceChildren();
  for (const p of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = p.label;
    b.title = `N = ${p.n.toLocaleString()}`;
    b.setAttribute('aria-pressed', String(p.n === currentN));
    b.disabled = busy;
    b.addEventListener('click', () => {
      if (busy) return;
      currentN = p.n;
      renderPresets();
      updateLimitWarning();
    });
    presetGroup.append(b);
  }
  updateLimitWarning();
}

function setBusy(on: boolean): void {
  busy = on;
  const isoOk = crossOriginIsolated && typeof SharedArrayBuffer === 'function';
  btnAll.disabled = on;
  btnBoot.disabled = on || !isoOk;
  btnReboot.disabled = on || !boxInstance;
  btnArm64Vk.disabled = on || !isoOk;
  btnArm64Cpu.disabled = on || !isoOk;
  btnWasmCpu.disabled = on || !isoOk || !hasWasmBench;
  btnWebgpu.disabled = on;
  btnJsCpu.disabled = on;
  btnStop.disabled = !on;
  itersInput.disabled = on;
  fallbackToggle.disabled = on;
  for (const b of opGroup.querySelectorAll('button')) b.disabled = on;
  for (const b of presetGroup.querySelectorAll('button')) b.disabled = on;
}

function updateBoxUi(stateText: string, tone: '' | 'ok' | 'warn' | 'err' = ''): void {
  boxBadge.textContent = stateText;
  if (tone) boxBadge.dataset.tone = tone;
  else delete boxBadge.dataset.tone;
  bootMsEl.textContent = boxBootMs === null ? '—' : `${fmtMs(boxBootMs)} ms`;
  sysrootMsEl.textContent = boxSysrootMs === null ? '—' : `${fmtMs(boxSysrootMs)} ms`;
  sysrootInfoEl.textContent =
    boxSysrootFiles > 0
      ? `${boxSysrootFiles} 个文件 (${(boxSysrootBytes / 1048576).toFixed(2)} MiB)，${boxSysrootSymlinks} 个符号链接${hasWasmBench ? '（含 vk-bench-wasm）' : ''}`
      : '—';
}

async function fetchManifest(): Promise<SysrootManifest> {
  if (manifestCache) return manifestCache;
  const url = new URL('../apps/arm64-vulkan/manifest.json', import.meta.url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`获取 ${url.pathname} 失败：HTTP ${res.status}（演示站缺少 arm64-vulkan sysroot）`);
  const data = (await res.json()) as SysrootManifest;
  manifestCache = data;
  hasWasmBench = data.files.some((f) => f.dst === '/usr/bin/vk-bench-wasm');
  return data;
}

async function ensureBox(): Promise<H5Box> {
  if (boxInstance) return boxInstance;
  if (!crossOriginIsolated || typeof SharedArrayBuffer !== 'function') {
    throw new Error('页面未处于跨源隔离环境（缺少 SharedArrayBuffer），无法启动 h5box。');
  }
  boxWarn.hidden = true;
  updateBoxUi('正在启动内核…', 'warn');
  setStatus('正在启动 h5box ARM64 内核…');
  log('启动 h5box (arm64: true)...');

  const tBoot0 = performance.now();
  const rootfsUrl = new URL('../rootfs.h5img', import.meta.url);
  const box = await boot({ rootfs: rootfsUrl, arm64: true });
  boxBootMs = performance.now() - tBoot0;
  log(`内核开机完成：${boxBootMs.toFixed(1)} ms`);

  updateBoxUi('正在安装 ARM64 sysroot…', 'warn');
  setStatus('正在下载并写入 ARM64 Vulkan sysroot…');
  const tSys0 = performance.now();
  const manifest = await fetchManifest();

  const dirs = new Set<string>();
  for (const f of manifest.files) {
    const d = f.dst.slice(0, f.dst.lastIndexOf('/'));
    if (d) dirs.add(d);
  }
  for (const s of manifest.symlinks) {
    const d = s.dst.slice(0, s.dst.lastIndexOf('/'));
    if (d) dirs.add(d);
  }
  for (const d of dirs) await box.createDirectory(d, { recursive: true });

  let totalBytes = 0;
  await Promise.all(
    manifest.files.map(async (f) => {
      const fileUrl = new URL(`../${f.url}`, import.meta.url);
      const res = await fetch(fileUrl);
      if (!res.ok) throw new Error(`下载 ${f.url} 失败：HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      totalBytes += buf.byteLength;
      await box.writeFile(f.dst, buf, { mode: f.mode });
    }),
  );

  if (manifest.symlinks.length > 0) {
    const script = manifest.symlinks.map((s) => `/bin/toolbox ln -sf "${s.target}" "${s.dst}"`).join(' && ');
    const r = await box.exec(script);
    if (r.exitCode !== 0) {
      throw new Error(`创建 sysroot 符号链接失败 (exit ${r.exitCode})：${r.stderr}`);
    }
  }

  boxSysrootMs = performance.now() - tSys0;
  boxSysrootFiles = manifest.files.length;
  boxSysrootSymlinks = manifest.symlinks.length;
  boxSysrootBytes = totalBytes;
  boxInstance = box;
  updateBoxUi('已就绪', 'ok');
  log(`ARM64 sysroot 安装完成：${boxSysrootMs.toFixed(1)} ms (${boxSysrootFiles} 文件, ${(totalBytes / 1048576).toFixed(2)} MiB, ${boxSysrootSymlinks} 链接)`);
  return box;
}

async function rebootBox(): Promise<void> {
  if (boxInstance) {
    const old = boxInstance;
    boxInstance = null;
    await old.shutdown().catch(() => {});
  }
  boxBootMs = null;
  boxSysrootMs = null;
  boxSysrootFiles = 0;
  boxSysrootSymlinks = 0;
  boxSysrootBytes = 0;
  updateBoxUi('未启动');
  log('已关闭旧盒子，下次运行将重新测开机与装 sysroot 耗时。');
}

function recordRow(row: BenchRow): void {
  rows.set(row.key, row);
  renderTable();
}

function makeErrorRow(pathId: PathId, op: Op, n: number, iters: number, fallback: boolean, device: string, error: string): BenchRow {
  return {
    key: `${op}:${n}:${pathId}`,
    op,
    n,
    iters,
    path: pathId,
    label: PATH_LABELS[pathId],
    fallback,
    setup_ms: null,
    first_ms: null,
    upload_ms: null,
    dispatch_ms: null,
    readback_ms: null,
    total_ms: null,
    gflops: null,
    ok: false,
    device,
    error,
  };
}

async function runBoxBinary(
  pathId: 'arm64-vk' | 'arm64-cpu' | 'wasm-cpu',
  bin: string,
  args: string[],
  op: Op,
  n: number,
  iters: number,
): Promise<BenchRow> {
  const box = await ensureBox();
  if (aborted) throw new Error('已取消');
  let stdout = '';
  let stderr = '';
  log(`执行 ${bin} ${args.join(' ')}`);
  const proc = box.run(bin, args, {
    onStdout: (d) => (stdout += dec.decode(d)),
    onStderr: (d) => (stderr += dec.decode(d)),
  });
  activeProc = proc;
  let code: number;
  try {
    code = await proc;
  } finally {
    if (activeProc === proc) activeProc = null;
  }
  if (stderr.trim()) log(`[stderr] ${stderr.trim()}`);
  const benchLine = stdout
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.startsWith('BENCH '));
  if (!benchLine) {
    const msg = stderr.trim() || stdout.trim() || `进程退出码 ${code}`;
    return makeErrorRow(pathId, op, n, iters, false, '—', msg);
  }
  const parsed = JSON.parse(benchLine.slice(6)) as RawBenchJson;
  log(`完成 ${PATH_LABELS[pathId]}: total=${parsed.total_ms.toFixed(2)}ms dispatch=${parsed.dispatch_ms.toFixed(2)}ms gflops=${parsed.gflops.toFixed(3)} ok=${parsed.ok}`);
  return {
    key: `${op}:${n}:${pathId}`,
    op,
    n,
    iters,
    path: pathId,
    label: PATH_LABELS[pathId],
    fallback: false,
    setup_ms: parsed.setup_ms,
    first_ms: parsed.first_ms,
    upload_ms: parsed.upload_ms,
    dispatch_ms: parsed.dispatch_ms,
    readback_ms: parsed.readback_ms,
    total_ms: parsed.total_ms,
    gflops: parsed.gflops,
    ok: parsed.ok && code === 0,
    device: parsed.device,
    ...(code !== 0 && !parsed.ok ? { error: `校验未通过 (exit ${code})` } : {}),
  };
}

async function runPageWebGpu(op: Op, n: number, iters: number, useFallback: boolean): Promise<BenchRow> {
  const pathId: PathId = useFallback ? 'webgpu-fallback' : 'webgpu';
  const gpu = (navigator as Navigator & { gpu?: GPU }).gpu;
  if (!gpu) {
    return makeErrorRow(pathId, op, n, iters, useFallback, '不可用', noWebGpuReason());
  }

  const matmul = op === 'matmul';
  const len = matmul ? n * n : n;
  const bytes = len * 4;
  const { a, b } = fillInputs(matmul, n);
  const cOut = new Float32Array(len);

  const t0 = performance.now();
  let adapter: GPUAdapter | null = null;
  try {
    adapter = await gpu.requestAdapter(useFallback ? { forceFallbackAdapter: true } : undefined);
  } catch (err) {
    return makeErrorRow(pathId, op, n, iters, useFallback, '不可用', `requestAdapter 失败：${String(err)}`);
  }
  if (!adapter) {
    const msg = useFallback ? '不可用（forceFallbackAdapter: true 返回 null）' : '无可用 WebGPU 适配器（返回 null）';
    return makeErrorRow(pathId, op, n, iters, useFallback, '不可用', msg);
  }

  const summary = await readAdapterSummary(adapter);
  const deviceLabel = formatAdapterName(summary);
  const lim = adapter.limits;
  const requiredLimits: Record<string, number> = {};
  if (lim) {
    if (lim.maxBufferSize) requiredLimits.maxBufferSize = lim.maxBufferSize;
    if (lim.maxStorageBufferBindingSize) requiredLimits.maxStorageBufferBindingSize = lim.maxStorageBufferBindingSize;
    if (lim.maxComputeWorkgroupsPerDimension) requiredLimits.maxComputeWorkgroupsPerDimension = lim.maxComputeWorkgroupsPerDimension;
  }

  let device: GPUDevice;
  try {
    device = await adapter.requestDevice({ requiredLimits });
  } catch {
    device = await adapter.requestDevice();
  }

  const uncaptured: string[] = [];
  const onUncaptured = (ev: Event): void => {
    ev.preventDefault?.();
    const err = (ev as Event & { error?: { message?: string } }).error;
    uncaptured.push(err?.message ?? String(ev));
  };
  device.addEventListener?.('uncapturederror', onUncaptured);

  const bufs: GPUBuffer[] = [];
  try {
    const storageUsage = BUFFER_STORAGE | BUFFER_COPY_DST | BUFFER_COPY_SRC;
    const bufA = device.createBuffer({ size: bytes, usage: storageUsage });
    const bufB = device.createBuffer({ size: bytes, usage: storageUsage });
    const bufC = device.createBuffer({ size: bytes, usage: storageUsage });
    const readBuf = device.createBuffer({ size: bytes, usage: BUFFER_MAP_READ | BUFFER_COPY_DST });
    bufs.push(bufA, bufB, bufC, readBuf);

    let pcBuf: GPUBuffer | null = null;
    if (matmul) {
      pcBuf = device.createBuffer({ size: 16, usage: BUFFER_UNIFORM | BUFFER_COPY_DST });
      bufs.push(pcBuf);
      device.queue.writeBuffer(pcBuf, 0, new Uint32Array([n, n, n, 0]));
    }

    const mod = device.createShaderModule({ code: matmul ? WGSL_MATMUL : WGSL_VECADD });
    const pipe = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module: mod, entryPoint: 'main' },
    });

    const entries: GPUBindGroupEntry[] = [
      { binding: 0, resource: { buffer: bufA } },
      { binding: 1, resource: { buffer: bufB } },
      { binding: 2, resource: { buffer: bufC } },
    ];
    if (pcBuf) entries.push({ binding: 3, resource: { buffer: pcBuf } });
    const bg = device.createBindGroup({ layout: pipe.getBindGroupLayout(0), entries });

    const setupMs = performance.now() - t0;

    const maxDim = device.limits?.maxComputeWorkgroupsPerDimension ?? 65535;
    let gx: number;
    let gy: number;
    if (matmul) {
      gx = Math.ceil(n / 8);
      gy = Math.ceil(n / 8);
    } else {
      const totalWg = Math.ceil(n / 64);
      if (totalWg <= maxDim) {
        gx = totalWg;
        gy = 1;
      } else {
        gx = maxDim;
        gy = Math.ceil(totalWg / maxDim);
      }
    }

    const up: number[] = [];
    const di: number[] = [];
    const rb: number[] = [];
    const to: number[] = [];
    let firstMs = 0;

    for (let it = 0; it <= iters; it++) {
      if (aborted) throw new Error('已取消');
      const s0 = performance.now();
      device.queue.writeBuffer(bufA, 0, a);
      device.queue.writeBuffer(bufB, 0, b);
      await device.queue.onSubmittedWorkDone();
      const s1 = performance.now();

      const enc = device.createCommandEncoder();
      const pass = enc.beginComputePass();
      pass.setPipeline(pipe);
      pass.setBindGroup(0, bg);
      pass.dispatchWorkgroups(gx, gy, 1);
      pass.end();
      device.queue.submit([enc.finish()]);
      await device.queue.onSubmittedWorkDone();
      const s2 = performance.now();

      const enc2 = device.createCommandEncoder();
      enc2.copyBufferToBuffer(bufC, 0, readBuf, 0, bytes);
      device.queue.submit([enc2.finish()]);
      await readBuf.mapAsync(MAP_READ);
      cOut.set(new Float32Array(readBuf.getMappedRange()));
      readBuf.unmap();
      const s3 = performance.now();

      if (it === 0) {
        firstMs = s3 - s0;
      } else {
        up.push(s1 - s0);
        di.push(s2 - s1);
        rb.push(s3 - s2);
        to.push(s3 - s0);
      }
    }

    const medUp = median(up);
    const medDi = median(di);
    const medRb = median(rb);
    const medTo = median(to);
    const ok = uncaptured.length === 0 && verifyOutputs(matmul, n, a, b, cOut);
    const work = matmul ? 2 * n * n * n : n;
    const gflops = medDi > 0 ? work / (medDi * 1e6) : 0;

    log(`完成 ${PATH_LABELS[pathId]}: total=${medTo.toFixed(2)}ms dispatch=${medDi.toFixed(2)}ms gflops=${gflops.toFixed(3)} ok=${ok} (${deviceLabel})`);
    if (uncaptured.length) log(`[WebGPU error] ${uncaptured.join('; ')}`);

    return {
      key: `${op}:${n}:${pathId}`,
      op,
      n,
      iters,
      path: pathId,
      label: PATH_LABELS[pathId],
      fallback: useFallback,
      setup_ms: setupMs,
      first_ms: firstMs,
      upload_ms: medUp,
      dispatch_ms: medDi,
      readback_ms: medRb,
      total_ms: medTo,
      gflops,
      ok,
      device: deviceLabel,
      ...(uncaptured.length ? { error: uncaptured[0] } : {}),
    };
  } finally {
    device.removeEventListener?.('uncapturederror', onUncaptured);
    for (const b of bufs) {
      try {
        b.destroy();
      } catch {}
    }
    try {
      device.destroy();
    } catch {}
  }
}

async function runJsCpu(op: Op, n: number, iters: number): Promise<BenchRow> {
  const matmul = op === 'matmul';
  const len = matmul ? n * n : n;
  const { a, b } = fillInputs(matmul, n);
  const c = new Float32Array(len);

  const to: number[] = [];
  let firstMs = 0;

  for (let it = 0; it <= iters; it++) {
    if (aborted) throw new Error('已取消');
    // Yield between iterations (outside timing) so status text can paint.
    await new Promise((r) => setTimeout(r, 0));
    const s0 = performance.now();
    if (matmul) {
      c.fill(0);
      for (let i = 0; i < n; i++) {
        const rowOff = i * n;
        for (let k = 0; k < n; k++) {
          const aik = a[rowOff + k];
          const bOff = k * n;
          for (let j = 0; j < n; j++) {
            c[rowOff + j] += aik * b[bOff + j];
          }
        }
      }
    } else {
      for (let i = 0; i < n; i++) c[i] = a[i] + b[i];
    }
    const s1 = performance.now();
    if (it === 0) firstMs = s1 - s0;
    else to.push(s1 - s0);
  }

  const medTo = median(to);
  const ok = verifyOutputs(matmul, n, a, b, c);
  const work = matmul ? 2 * n * n * n : n;
  const gflops = medTo > 0 ? work / (medTo * 1e6) : 0;
  log(`完成 ${PATH_LABELS['js-cpu']}: total=${medTo.toFixed(2)}ms gflops=${gflops.toFixed(3)} ok=${ok}`);

  return {
    key: `${op}:${n}:js-cpu`,
    op,
    n,
    iters,
    path: 'js-cpu',
    label: PATH_LABELS['js-cpu'],
    fallback: false,
    setup_ms: 0,
    first_ms: firstMs,
    upload_ms: 0,
    dispatch_ms: medTo,
    readback_ms: 0,
    total_ms: medTo,
    gflops,
    ok,
    device: 'JS Float32Array (i-k-j)',
  };
}

function findWebGpuRef(op: Op, n: number): { row: BenchRow; isFallbackRef: boolean } | null {
  const hw = rows.get(`${op}:${n}:webgpu`);
  if (hw && hw.ok && hw.total_ms && hw.dispatch_ms) return { row: hw, isFallbackRef: false };
  const fb = rows.get(`${op}:${n}:webgpu-fallback`);
  if (fb && fb.ok && fb.total_ms && fb.dispatch_ms) return { row: fb, isFallbackRef: true };
  return null;
}

function sortedRows(): BenchRow[] {
  return [...rows.values()].sort((a, b) => {
    if (a.op !== b.op) return a.op.localeCompare(b.op);
    if (a.n !== b.n) return a.n - b.n;
    return PATH_ORDER.indexOf(a.path) - PATH_ORDER.indexOf(b.path);
  });
}

function computeRatios(r: BenchRow): { vsTotal: number | null; vsDispatch: number | null; refKind: 'webgpu' | 'webgpu-fallback' | null } {
  const ref = findWebGpuRef(r.op, r.n);
  if (!ref || !r.ok || r.total_ms === null || r.dispatch_ms === null || !ref.row.total_ms || !ref.row.dispatch_ms) {
    return { vsTotal: null, vsDispatch: null, refKind: null };
  }
  return {
    vsTotal: r.total_ms / ref.row.total_ms,
    vsDispatch: r.dispatch_ms / ref.row.dispatch_ms,
    refKind: ref.isFallbackRef ? 'webgpu-fallback' : 'webgpu',
  };
}

function renderTable(): void {
  const list = sortedRows();
  resultsBody.replaceChildren();
  if (list.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 12;
    td.className = 'left muted';
    td.textContent = '尚无结果，点击上方按钮开始测试。';
    tr.append(td);
    resultsBody.append(tr);
    return;
  }

  for (const r of list) {
    const tr = document.createElement('tr');
    if (!r.ok) tr.className = 'err-row';

    const cells: { text: string; cls?: string; sub?: string }[] = [
      { text: `${r.op} ${fmtSize(r.op, r.n)} (×${r.iters})`, cls: 'left' },
      { text: r.label, cls: 'left' },
      { text: fmtMs(r.setup_ms) },
      { text: fmtMs(r.first_ms) },
      { text: fmtMs(r.upload_ms) },
      { text: fmtMs(r.dispatch_ms) },
      { text: fmtMs(r.readback_ms) },
      { text: fmtMs(r.total_ms) },
      { text: fmtGflops(r.gflops) },
    ];

    const ratios = computeRatios(r);
    if (ratios.vsTotal !== null && ratios.vsDispatch !== null) {
      const isSelf = r.path === ratios.refKind;
      const tag = ratios.refKind === 'webgpu-fallback' ? ' (vs 回退)' : '';
      cells.push({
        text: isSelf ? `1.00× (基准${tag})` : `${ratios.vsTotal.toFixed(2)}×${tag}`,
        sub: isSelf ? '' : `dispatch ${ratios.vsDispatch.toFixed(2)}×`,
      });
    } else {
      cells.push({ text: '—' });
    }

    cells.push({ text: r.ok ? '✓' : '✗', cls: r.ok ? 'ok-yes' : 'ok-no' });
    cells.push({ text: r.error ? `${r.device} — ${r.error}` : r.device, cls: 'device' });

    for (const c of cells) {
      const td = document.createElement('td');
      if (c.cls) td.className = c.cls;
      td.textContent = c.text;
      if (c.sub) {
        const span = document.createElement('span');
        span.className = 'ratio-sub';
        span.textContent = c.sub;
        td.append(span);
      }
      tr.append(td);
    }
    resultsBody.append(tr);
  }
}

function buildExportObject(): Record<string, unknown> {
  return {
    timestamp: new Date().toISOString(),
    userAgent: navigator.userAgent,
    crossOriginIsolated,
    gpu: {
      defaultAdapter: defaultAdapterInfo,
      fallbackAdapter: fallbackAdapterInfo,
    },
    box: {
      boot_ms: boxBootMs === null ? null : Number(boxBootMs.toFixed(3)),
      sysroot_ms: boxSysrootMs === null ? null : Number(boxSysrootMs.toFixed(3)),
      sysroot_files: boxSysrootFiles,
      sysroot_symlinks: boxSysrootSymlinks,
      sysroot_bytes: boxSysrootBytes,
    },
    results: sortedRows().map((r) => {
      const ratios = computeRatios(r);
      return {
        op: r.op,
        n: r.n,
        iters: r.iters,
        path: r.path,
        label: r.label,
        fallback: r.fallback,
        setup_ms: r.setup_ms === null ? null : Number(r.setup_ms.toFixed(3)),
        first_ms: r.first_ms === null ? null : Number(r.first_ms.toFixed(3)),
        upload_ms: r.upload_ms === null ? null : Number(r.upload_ms.toFixed(3)),
        dispatch_ms: r.dispatch_ms === null ? null : Number(r.dispatch_ms.toFixed(3)),
        readback_ms: r.readback_ms === null ? null : Number(r.readback_ms.toFixed(3)),
        total_ms: r.total_ms === null ? null : Number(r.total_ms.toFixed(3)),
        gflops: r.gflops === null ? null : Number(r.gflops.toFixed(4)),
        vs_webgpu_total: ratios.vsTotal === null ? null : Number(ratios.vsTotal.toFixed(3)),
        vs_webgpu_dispatch: ratios.vsDispatch === null ? null : Number(ratios.vsDispatch.toFixed(3)),
        vs_ref: ratios.refKind,
        ok: r.ok,
        device: r.device,
        ...(r.error ? { error: r.error } : {}),
      };
    }),
  };
}

async function runSinglePath(kind: 'arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'js-cpu'): Promise<BenchRow> {
  const op = currentOp;
  const n = currentN;
  const iters = getIters();
  const useFallback = fallbackToggle.checked;
  const label = kind === 'webgpu' ? PATH_LABELS[useFallback ? 'webgpu-fallback' : 'webgpu'] : PATH_LABELS[kind];
  setStatus(`正在运行 ${label}（${op} ${fmtSize(op, n)}, ${iters} 轮）…`);

  let row: BenchRow;
  try {
    if (kind === 'arm64-vk') {
      row = await runBoxBinary('arm64-vk', '/usr/bin/vk-bench', ['--mode', 'vk', '--op', op, '--n', String(n), '--iters', String(iters)], op, n, iters);
    } else if (kind === 'arm64-cpu') {
      row = await runBoxBinary('arm64-cpu', '/usr/bin/vk-bench', ['--mode', 'cpu', '--op', op, '--n', String(n), '--iters', String(iters)], op, n, iters);
    } else if (kind === 'wasm-cpu') {
      row = await runBoxBinary('wasm-cpu', '/usr/bin/vk-bench-wasm', ['--op', op, '--n', String(n), '--iters', String(iters)], op, n, iters);
    } else if (kind === 'webgpu') {
      row = await runPageWebGpu(op, n, iters, useFallback);
    } else {
      row = await runJsCpu(op, n, iters);
    }
  } catch (err) {
    const pid: PathId = kind === 'webgpu' ? (useFallback ? 'webgpu-fallback' : 'webgpu') : kind;
    const msg = String((err as Error)?.message ?? err);
    log(`错误 (${label}): ${msg}`);
    row = makeErrorRow(pid, op, n, iters, kind === 'webgpu' && useFallback, '—', msg);
  }
  recordRow(row);
  return row;
}

async function runQueued(kinds: ('arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'js-cpu')[]): Promise<BenchRow[]> {
  if (busy) return [];
  aborted = false;
  setBusy(true);
  const out: BenchRow[] = [];
  try {
    for (const k of kinds) {
      if (aborted) break;
      out.push(await runSinglePath(k));
    }
    setStatus(aborted ? '已停止。' : `完成（${currentOp} ${fmtSize(currentOp, currentN)}）。`);
  } finally {
    setBusy(false);
  }
  return out;
}

// --- Event wiring ---

for (const b of opGroup.querySelectorAll<HTMLButtonElement>('button[data-op]')) {
  b.addEventListener('click', () => {
    if (busy) return;
    currentOp = b.dataset.op as Op;
    for (const other of opGroup.querySelectorAll('button[data-op]')) {
      other.setAttribute('aria-pressed', String(other === b));
    }
    renderPresets();
  });
}

btnBoot.addEventListener('click', async () => {
  if (busy) return;
  aborted = false;
  setBusy(true);
  try {
    await ensureBox();
    setStatus('盒子已就绪，可以运行盒内路径。');
  } catch (err) {
    const msg = String((err as Error)?.message ?? err);
    boxWarn.hidden = false;
    boxWarn.dataset.tone = 'err';
    boxWarn.textContent = msg;
    updateBoxUi('启动失败', 'err');
    setStatus(`盒子启动失败：${msg}`);
    log(`盒子启动失败：${msg}`);
  } finally {
    setBusy(false);
  }
});

btnReboot.addEventListener('click', async () => {
  if (busy) return;
  setBusy(true);
  try {
    await rebootBox();
    setStatus('已重启（盒子已关闭）。');
  } finally {
    setBusy(false);
  }
});

btnAll.addEventListener('click', () => {
  const isoOk = crossOriginIsolated && typeof SharedArrayBuffer === 'function';
  const list: ('arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'js-cpu')[] = ['webgpu'];
  if (isoOk) {
    list.push('arm64-vk');
    if (hasWasmBench) list.push('wasm-cpu');
    list.push('arm64-cpu');
  }
  list.push('js-cpu');
  void runQueued(list);
});

btnArm64Vk.addEventListener('click', () => void runQueued(['arm64-vk']));
btnArm64Cpu.addEventListener('click', () => void runQueued(['arm64-cpu']));
btnWebgpu.addEventListener('click', () => void runQueued(['webgpu']));
btnJsCpu.addEventListener('click', () => void runQueued(['js-cpu']));
btnWasmCpu.addEventListener('click', () => void runQueued(['wasm-cpu']));

btnStop.addEventListener('click', () => {
  aborted = true;
  setStatus('正在停止…');
  if (activeProc) {
    void activeProc.kill(9).catch(() => {});
  }
});

btnClear.addEventListener('click', () => {
  rows.clear();
  renderTable();
  copyFeedback.textContent = '';
});

btnClearLog.addEventListener('click', () => {
  logEl.textContent = '';
});

btnCopy.addEventListener('click', async () => {
  const text = JSON.stringify(buildExportObject(), null, 2);
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    ta.remove();
  }
  copyFeedback.textContent = ok ? `已复制 ${rows.size} 条结果 JSON` : '剪贴板不可用（可在控制台调用 vkBench.getExportJson()）';
  setTimeout(() => {
    if (copyFeedback.textContent.startsWith('已复制')) copyFeedback.textContent = '';
  }, 4000);
});

// Expose a clean helper for automated verification / console inspection.
Object.assign(window, {
  vkBench: {
    setConfig(op: Op, n: number, iters?: number, useFallback?: boolean) {
      currentOp = op;
      currentN = n;
      if (iters !== undefined) itersInput.value = String(iters);
      if (useFallback !== undefined) fallbackToggle.checked = useFallback;
      for (const b of opGroup.querySelectorAll<HTMLButtonElement>('button[data-op]')) {
        b.setAttribute('aria-pressed', String(b.dataset.op === op));
      }
      renderPresets();
    },
    ensureBox,
    runPath: (k: 'arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'js-cpu') => runQueued([k]),
    runAll: () => {
      const isoOk = crossOriginIsolated && typeof SharedArrayBuffer === 'function';
      const list: ('arm64-vk' | 'arm64-cpu' | 'wasm-cpu' | 'webgpu' | 'js-cpu')[] = ['webgpu'];
      if (isoOk) {
        list.push('arm64-vk');
        if (hasWasmBench) list.push('wasm-cpu');
        list.push('arm64-cpu');
      }
      list.push('js-cpu');
      return runQueued(list);
    },
    getExportJson: () => buildExportObject(),
    ready: Promise.resolve(),
  },
});

// --- Init ---

async function init(): Promise<void> {
  const isoOk = crossOriginIsolated && typeof SharedArrayBuffer === 'function';
  isoVal.textContent = isoOk ? '已跨源隔离 (SharedArrayBuffer 可用)' : '未跨源隔离（SharedArrayBuffer 不可用）';
  if (!isoOk) {
    boxWarn.hidden = false;
    boxWarn.dataset.tone = 'err';
    boxWarn.textContent = !isSecureContext
      ? '当前地址不是安全上下文（请使用 http://localhost 或 https://），无法启动盒内路径。'
      : '页面未启用 COOP/COEP 跨源隔离，无法启动盒内路径；页面 WebGPU 与 JS CPU 仍可运行。';
    updateBoxUi('不可用', 'err');
  }

  renderPresets();
  await probeAdapters();

  // Pre-check whether manifest & vk-bench-wasm are present on the server (non-fatal).
  if (isoOk) {
    try {
      const m = await fetchManifest();
      sysrootInfoEl.textContent = `待安装：${m.files.length} 个文件${m.totalBytes ? ` (${(m.totalBytes / 1048576).toFixed(2)} MiB)` : ''}，${m.symlinks.length} 个链接${hasWasmBench ? '（含 vk-bench-wasm）' : ''}`;
      if (!hasWasmBench) {
        btnWasmCpu.title = '当前演示站未带 vk-bench-wasm';
      }
    } catch (err) {
      boxWarn.hidden = false;
      boxWarn.dataset.tone = 'warn';
      boxWarn.textContent = String((err as Error)?.message ?? err);
    }
  }
  setBusy(false);
}

const initPromise = init().catch((err) => {
  log(`初始化异常：${String(err)}`);
  setStatus(`初始化异常：${String(err)}`);
});
(window as unknown as { vkBench: { ready: Promise<void> } }).vkBench.ready = initPromise;
