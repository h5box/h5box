// Shared constants for 3D Modeling (/usr/bin/modeling) integration and browser E2E tests.
export const MODELING = 'modeling';
export const MODELING_CLI = 'modeling-cli';
export const MODELING_ENV = {
  HOME: '/root',
  LANG: 'zh_CN.UTF-8',
};

/** Exact stderr lines emitted by h5box_wgpu::pick for WebGPU vs GLES fallback (same format as 99-display-egui.mjs). */
export const MODELING_ON_WEBGPU = /^h5box-wgpu: backend webgpu$/m;
export const MODELING_FELL_BACK_GL = /^h5box-wgpu: backend gl \(webgpu: .*(no WebGPU|no GPU here|gave no WebGPU adapter)/m;
/** Tight no-GPU error matchers: libEGL missing-GPU line + final surface creation failure + exit code 1, never a panic. */
export const NO_MODELING_GPU_EGL = /libEGL: no GPU here.*OpenGL ES needs a browser page with WebGL 2 in workers/i;
export const NO_MODELING_GPU_FINAL = /Failed to create surface for any enabled backend/i;
export const NO_MODELING_PANIC = /panicked at|unreachable|RuntimeError/;
export const NO_MODELING_GPU_EXIT = 1;

export const SAMPLE_SC_PATH = '/tmp/modeling-sample.sc';
export const SAMPLE_SAVED_SC_PATH = '/tmp/modeling-saved.sc';
export const SAMPLE_STEP_PATH = '/tmp/modeling-sample.step';
export const SAMPLE_PORTAL_STEP_PATH = '/tmp/modeling-portal-step.step';
export const SAMPLE_PNG_PATH = '/tmp/modeling-sample.png';
