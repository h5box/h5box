// Types of trail-to-replay.mjs, for its tests.
import type { Step } from '../demo/replay/scripts.ts';

export interface TrailCall {
  id: string;
  tool: string;
  title: string;
  args: unknown;
  output: string;
  isError: boolean;
  ms: number;
}
export interface Trail {
  dir: string;
  end: string | null;
  turns: { text: string; calls: TrailCall[] }[];
}
export interface Edit {
  drop?: Record<string, string>;
  say?: Record<string, string>;
  title?: Record<string, string>;
  hold?: Record<string, number>;
  show?: Record<string, boolean>;
  bind?: Record<string, { from: string; pattern: string }>;
}
export interface Converted {
  steps: Step[];
  changes: string[];
  calls: { key: string; output: string; fails: boolean }[];
}
export function edits(before: string, after: string): string[];
export function failed(call: TrailCall): boolean;
export function convert(trail: Trail, edit?: Edit): Converted;
export function module(id: string, converted: Record<'zh' | 'en', Converted>): string;
