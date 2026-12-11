// Plays a replay (scripts.ts) in this page's box: the AI's words typed out, its tool calls run with h5box/agent's tools as a model's
// would be (runTool), one at a time. Pauses between steps, when asked or when the visitor takes the desktop; stopping ends the call that
// runs (bash: with its processes). What a step shows is what the box gave back.
import type { H5Box } from '../../src/index.ts';
import { AgentToolkit, runTool } from '../../src/agent/index.ts';
import { DIR, type Call, type Script, type Words } from './scripts.ts';

export type StepState = 'running' | 'done' | 'failed' | 'stopped';

export interface StepView {
  title: string;
  /** bash's command, else the call as JSON: shown when the step is opened. */
  command: string;
  output: string;
  state: StepState;
  /** A desktop screenshot the call gave, as a data: URL. */
  shot?: string;
}

export type Entry = { kind: 'user'; text: string } | { kind: 'ai'; text: string; shown: number } | { kind: 'steps'; steps: StepView[] };

/** paused: by the visitor's button; taken: the visitor used the desktop. */
export type PlayState = 'idle' | 'playing' | 'paused' | 'taken' | 'done' | 'failed' | 'stopped';

const STOPPED = Symbol('stopped');
/** Typed characters a second, and the breath between steps (ms), at 1×. */
const CPS = 40;
const BREATH = 500;

export class Player {
  state: PlayState = 'idle';
  script: Script | null = null;
  entries: Entry[] = [];
  speed: 1 | 2 = 1;
  private readonly kit: AgentToolkit;
  private abort: AbortController | null = null;
  private resume: (() => void) | null = null;
  /** The windows on the screen when the play started: those it opened are the others. */
  private before = new Set<number>();
  private run = 0;
  private readonly box: H5Box;
  private readonly lang: 'zh' | 'en';
  private readonly changed: () => void;

  constructor(box: H5Box, lang: 'zh' | 'en', changed: () => void) {
    this.box = box;
    this.lang = lang;
    this.changed = changed;
    this.kit = new AgentToolkit(box, { desktop: true, checkpoints: true, cwd: DIR });
  }

  private t(words: Words | string): string {
    return typeof words === 'string' ? words : words[this.lang];
  }

  private set(state: PlayState): void {
    this.state = state;
    this.changed();
  }

  /** Plays a script from its start: what an earlier play left (windows, files) goes first. */
  async play(script: Script): Promise<void> {
    this.stop();
    const run = ++this.run;
    const abort = (this.abort = new AbortController());
    this.script = script;
    this.entries = [];
    this.set('playing');
    try {
      await this.reset(script);
      this.before = new Set((await this.box.display.windows()).map((w) => w.id));
      this.entries.push({ kind: 'user', text: this.t(script.ask) });
      this.changed();
      const captured = new Map<string, string>();
      let group: Extract<Entry, { kind: 'steps' }> | null = null;
      for (const step of script.steps) {
        await this.gate(abort.signal);
        await this.sleep(BREATH, abort.signal);
        if ('say' in step) {
          group = null;
          await this.type(this.t(step.say), abort.signal);
          continue;
        }
        if (!group) this.entries.push((group = { kind: 'steps', steps: [] }));
        const ok = await this.call(step, group, captured, abort.signal);
        if (!ok) {
          if (run === this.run) this.set('failed');
          return;
        }
      }
      if (run === this.run) this.set('done');
    } catch (err) {
      if (err !== STOPPED && run === this.run) {
        console.warn('replay:', err);
        this.set('failed');
      }
    }
  }

  private async call(step: Call, group: Extract<Entry, { kind: 'steps' }>, captured: Map<string, string>, signal: AbortSignal): Promise<boolean> {
    const args = this.args(step.args, captured);
    const view: StepView = {
      title: this.t(step.title),
      command: typeof args.command === 'string' ? args.command : `${step.tool} ${JSON.stringify(args)}`,
      output: '',
      state: 'running',
    };
    group.steps.push(view);
    this.changed();
    for (;;) {
      let out;
      try {
        out = await runTool(this.kit, step.tool, args, { signal });
      } catch (err) {
        if (signal.aborted) {
          view.state = 'stopped';
          this.changed();
          throw STOPPED;
        }
        throw err;
      }
      if (signal.aborted) {
        view.state = 'stopped';
        this.changed();
        throw STOPPED;
      }
      // The desktop's arbiter turned the call away: the visitor is at it. Waits for them, then tries again.
      if (out.isError && /The user (is using|took over) the desktop/.test(out.content)) {
        this.takeover();
        await this.gate(signal);
        continue;
      }
      view.output = out.content;
      const img = out.images?.[0];
      if (img) view.shot = `data:${img.mimeType};base64,${base64(img.data)}`;
      // bash's non-zero exit is not an error to the toolkit (a model reads it in the text); a script's command is meant to succeed.
      const failed = out.isError || (step.tool === 'bash' && /^Exit code [1-9]\d*\.$/m.test(out.content));
      view.state = failed ? 'failed' : 'done';
      if (step.capture) {
        const m = new RegExp(step.capture.pattern).exec(out.content);
        if (m?.[1] !== undefined) captured.set(step.capture.name, m[1]);
      }
      this.changed();
      return !failed;
    }
  }

  /** The call's arguments in the page's language, with what earlier steps captured put in ("{{cp}}" alone: a number if it is one). */
  private args(args: Call['args'], captured: Map<string, string>): Record<string, unknown> {
    const fill = (v: unknown): unknown => {
      if (isWords(v)) v = this.t(v);
      if (typeof v === 'string') {
        const whole = /^\{\{(\w+)\}\}$/.exec(v);
        if (whole && captured.has(whole[1]) && /^\d+$/.test(captured.get(whole[1])!)) return Number(captured.get(whole[1]));
        return v.replace(/\{\{(\w+)\}\}/g, (all, name: string) => captured.get(name) ?? all);
      }
      if (Array.isArray(v)) return v.map(fill);
      return v;
    };
    return Object.fromEntries(Object.entries(args).map(([k, v]) => [k, fill(v)]));
  }

  private async type(text: string, signal: AbortSignal): Promise<void> {
    const entry: Extract<Entry, { kind: 'ai' }> = { kind: 'ai', text, shown: 0 };
    this.entries.push(entry);
    while (entry.shown < text.length) {
      await this.gate(signal);
      entry.shown = Math.min(text.length, entry.shown + 2);
      this.changed();
      await this.sleep((2 * 1000) / CPS, signal);
    }
  }

  /** The windows the last play opened are closed (their programs ended), and /opt/replay holds the script's files alone. */
  private async reset(script: Script): Promise<void> {
    const opened = (await this.box.display.windows()).filter((w) => !this.before.has(w.id) && w.pid > 0);
    this.before = new Set();
    if (opened.length) await this.box.exec(`kill ${[...new Set(opened.map((w) => w.pid))].join(' ')} 2>/dev/null; true`);
    // Emptied, not removed: the shell session the tools share has it as its working directory, and would be left in a deleted one.
    await this.box.exec(`mkdir -p ${DIR} && find ${DIR} -mindepth 1 -maxdepth 1 -exec rm -rf {} +`);
    for (const [name, words] of Object.entries(script.files)) {
      const path = `${DIR}/${name}`;
      await this.box.exec(`mkdir -p "$(dirname '${path}')"`);
      await this.box.writeFile(path, this.t(words));
    }
  }

  pause(): void {
    if (this.state === 'playing') this.set('paused');
  }

  /** The visitor used the desktop: the play waits for them. */
  takeover(): void {
    if (this.state === 'playing') this.set('taken');
  }

  go(): void {
    if (this.state !== 'paused' && this.state !== 'taken') return;
    this.set('playing');
    const r = this.resume;
    this.resume = null;
    r?.();
  }

  stop(): void {
    if (!this.abort) return;
    this.abort.abort();
    this.abort = null;
    const r = this.resume;
    this.resume = null;
    r?.();
    // The call that runs comes back when its processes have ended: its step reads stopped from now.
    for (const e of this.entries) if (e.kind === 'steps') for (const s of e.steps) if (s.state === 'running') s.state = 'stopped';
    if (this.state === 'playing' || this.state === 'paused' || this.state === 'taken') this.set('stopped');
  }

  /** Back to the list: the play stops, what it showed goes. */
  close(): void {
    this.stop();
    this.script = null;
    this.entries = [];
    this.set('idle');
  }

  private async gate(signal: AbortSignal): Promise<void> {
    while (this.state === 'paused' || this.state === 'taken') await new Promise<void>((r) => (this.resume = r));
    if (signal.aborted) throw STOPPED;
  }

  private sleep(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) return reject(STOPPED);
      const t = setTimeout(() => {
        signal.removeEventListener('abort', off);
        resolve();
      }, ms / this.speed);
      const off = () => {
        clearTimeout(t);
        reject(STOPPED);
      };
      signal.addEventListener('abort', off, { once: true });
    });
  }
}

const isWords = (v: unknown): v is Words => !!v && typeof v === 'object' && !Array.isArray(v) && 'zh' in v && 'en' in v;

function base64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
