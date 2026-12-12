// Plays a replay (scripts.ts) in this page's box: the AI's words typed out, its tool calls run with h5box/agent's tools as a model's
// would be (runTool), one at a time. Each call takes at least its `hold`, so that every play keeps the same pace. Pauses between steps,
// when asked or when the visitor takes the desktop; stopping ends the call that runs (bash: with its processes). What a step shows is
// what the box gave back.
import type { H5Box } from '../../src/index.ts';
import { AgentToolkit, CHECKPOINT_TOOLS, genericTools, readAgentNotes, runTool, toolDefinitions, type ToolOutput } from '../../src/agent/index.ts';
import { stepsOf, type Call, type Script, type Words } from './scripts.ts';

export type StepState = 'running' | 'done' | 'failed' | 'stopped';

export interface StepView {
  title: string;
  /** bash's command, else the call as JSON: shown when the step is opened. */
  command: string;
  output: string;
  state: StepState;
  /** It opens on what came back (Call.show). */
  show: boolean;
  /** A desktop screenshot the call gave, as a data: URL. */
  shot?: string;
}

export type Entry = { kind: 'user'; text: string } | { kind: 'ai'; text: string; shown: number } | { kind: 'steps'; steps: StepView[] };

/** paused: by the visitor's button; taken: the visitor used the desktop. */
export type PlayState = 'idle' | 'playing' | 'paused' | 'taken' | 'done' | 'failed' | 'stopped';

export interface PlayerOptions {
  /** The folder the replay works in (a checkpoint must cover it); its files are the script's at each play's start. */
  dir: string;
}

/** A model's run in the page (Player.live), for scripts/record-agent.mjs. */
export interface LiveRun {
  /** What the person asks, in the page's language; the folder the run works in. */
  ask: string;
  dir: string;
  /** The tools offered (h5box/agent's, but the checkpoints), as Chat Completions wants them; the box's notes for a model. */
  tools: Record<string, unknown>[];
  notes: string;
  say(text: string): void;
  /** Runs a call, shown as a step with `title`; what it gave back (images left out: a text model's run). */
  call(tool: string, args: Record<string, unknown>, title: string): Promise<{ content: string; isError: boolean }>;
  end(failed?: boolean): void;
}

const STOPPED = Symbol('stopped');
/**
 * Typed characters a second, and the breath between steps (ms), at 1×. English takes some three times the characters of the
 * Chinese for the same words: typed that much faster, a sentence takes as long.
 */
const CPS = 50;
const BREATH = 350;
const PACE = { zh: 1, en: 2.8 };

export class Player {
  state: PlayState = 'idle';
  script: Script | null = null;
  entries: Entry[] = [];
  speed: 1 | 2 = 1;
  readonly dir: string;
  private readonly kit: AgentToolkit;
  private abort: AbortController | null = null;
  private resume: (() => void) | null = null;
  /** The windows on the screen when the last play (or warming up) started: those it opened are the others. None yet: nothing to close. */
  private before: Set<number> | null = null;
  private run = 0;
  private readonly box: H5Box;
  private readonly lang: 'zh' | 'en';
  private readonly changed: () => void;

  constructor(box: H5Box, lang: 'zh' | 'en', changed: () => void, options: PlayerOptions) {
    this.box = box;
    this.lang = lang;
    this.changed = changed;
    this.dir = options.dir;
    this.kit = new AgentToolkit(box, { desktop: true, checkpoints: true, cwd: options.dir });
  }

  private t(words: Words | string): string {
    return typeof words === 'string' ? words : words[this.lang];
  }

  private set(state: PlayState): void {
    this.state = state;
    this.changed();
  }

  /**
   * Before a recording: what loads slowly the first time (the script's `warm` commands, its programs started once and ended), then
   * the script's files, so that the play that follows runs as every later one does.
   */
  async warm(script: Script): Promise<void> {
    this.before = new Set((await this.box.display.windows()).map((w) => w.id));
    for (const cmd of script.warm) {
      const r = await this.box.exec(cmd, { timeoutMs: 120_000 });
      if (r.exitCode !== 0) throw new Error(`warming up: ${cmd}: ${r.stderr || r.exitCode}`);
    }
    for (const app of script.apps) {
      const pid = await this.box.display.launch(app);
      const mine = async () => (await this.box.display.windows()).filter((w) => w.pid === pid);
      // Its window up: the program is loaded and compiled.
      for (const end = performance.now() + 60_000; !(await mine()).length; ) {
        if (performance.now() > end) throw new Error(`warming up: ${app} showed no window`);
        await new Promise((r) => setTimeout(r, 100));
      }
      // Closed as by its close button: one ended while starting may take its next start for a crash (Image Editor then
      // falls back to its CPU path, with a dialog saying so).
      for (const w of await mine()) await this.box.display.close(w.id);
      for (const end = performance.now() + 10_000; (await mine()).length && performance.now() < end; ) await new Promise((r) => setTimeout(r, 100));
      await this.box.exec(`kill ${pid} 2>/dev/null; true`);
    }
    await this.reset(script);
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
      const captured = new Map<string, string>([['dir', this.dir]]);
      let group: Extract<Entry, { kind: 'steps' }> | null = null;
      for (const step of stepsOf(script, this.lang)) {
        await this.gate(abort.signal);
        await this.sleep(BREATH, abort.signal);
        if ('say' in step) {
          group = null;
          await this.type(this.t(step.say), abort.signal);
          continue;
        }
        if (!group) this.entries.push((group = { kind: 'steps', steps: [] }));
        const ok = await this.call(step, group, captured, abort.signal);
        if (!ok && !step.fails) {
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
    const begun = performance.now();
    const { view, out } = await this.step(step.tool, args, this.t(step.title), !!step.show, group, signal);
    if (step.capture) {
      const m = new RegExp(step.capture.pattern).exec(out.content);
      if (m?.[1] !== undefined) captured.set(step.capture.name, m[1]);
    }
    const ok = view.state === 'done';
    if (ok || step.fails) await this.sleep(step.hold - (performance.now() - begun) * this.speed, signal);
    return ok;
  }

  /** Runs a tool call as a step of `group`, shown as it goes; stopped: throws STOPPED. */
  private async step(tool: string, args: Record<string, unknown>, title: string, show: boolean, group: Extract<Entry, { kind: 'steps' }>, signal?: AbortSignal): Promise<{ view: StepView; out: ToolOutput }> {
    const view: StepView = {
      title,
      command: typeof args.command === 'string' ? args.command : `${tool} ${JSON.stringify(args)}`,
      output: '',
      state: 'running',
      show,
    };
    group.steps.push(view);
    this.changed();
    for (;;) {
      let out;
      try {
        out = await runTool(this.kit, tool, args, { signal });
      } catch (err) {
        if (signal?.aborted) {
          view.state = 'stopped';
          this.changed();
          throw STOPPED;
        }
        throw err;
      }
      if (signal?.aborted) {
        view.state = 'stopped';
        this.changed();
        throw STOPPED;
      }
      // The desktop's arbiter turned the call away: the visitor is at it. Waits for them, then tries again.
      if (signal && out.isError && /The user (is using|took over) the desktop/.test(out.content)) {
        this.takeover();
        await this.gate(signal);
        continue;
      }
      view.output = out.content;
      const img = out.images?.[0];
      if (img) view.shot = `data:${img.mimeType};base64,${base64(img.data)}`;
      // bash's non-zero exit is not an error to the toolkit (a model reads it in the text); a script's command is meant to succeed.
      view.state = out.isError || (tool === 'bash' && /^Exit code [1-9]\d*\.$/m.test(out.content)) ? 'failed' : 'done';
      this.changed();
      return { view, out };
    }
  }

  /**
   * A model's run, recorded (scripts/record-agent.mjs): the script's start as a play's, then what the model says and the calls it
   * makes, shown as they come. The page's language is the run's.
   */
  async live(script: Script): Promise<LiveRun> {
    this.stop();
    this.script = script;
    this.entries = [];
    await this.reset(script);
    this.before = new Set((await this.box.display.windows()).map((w) => w.id));
    const ask = this.t(script.ask);
    this.entries.push({ kind: 'user', text: ask });
    this.set('playing');
    let group: Extract<Entry, { kind: 'steps' }> | null = null;
    return {
      ask,
      dir: this.dir,
      tools: toolDefinitions('openai-chat', genericTools(this.kit).filter((t) => !CHECKPOINT_TOOLS.includes(t))),
      notes: await readAgentNotes(this.box),
      say: (text) => {
        group = null;
        this.entries.push({ kind: 'ai', text, shown: text.length });
        this.changed();
      },
      call: async (tool, args, title) => {
        if (!group) this.entries.push((group = { kind: 'steps', steps: [] }));
        const { out } = await this.step(tool, args, title, false, group);
        return { content: out.content, isError: out.isError };
      },
      end: (failed) => this.set(failed ? 'failed' : 'done'),
    };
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
    const step = Math.round(2 * PACE[this.lang]);
    while (entry.shown < text.length) {
      await this.gate(signal);
      entry.shown = Math.min(text.length, entry.shown + step);
      this.changed();
      await this.sleep((step * 1000) / (CPS * PACE[this.lang]), signal);
    }
  }

  /**
   * The windows the last play opened are closed (their programs ended; a page's window, such as the browser's, closed), and the
   * folder holds the script's files and data alone: launchers (*.desktop: the desktop's icons, while recording) stay. The tools'
   * shell is back in the folder.
   */
  private async reset(script: Script): Promise<void> {
    const before = this.before;
    this.before = null;
    const opened = before ? (await this.box.display.windows()).filter((w) => !before.has(w.id)) : [];
    const pids = new Set(opened.filter((w) => w.pid > 0).map((w) => w.pid));
    if (pids.size) await this.box.exec(`kill ${[...pids].join(' ')} 2>/dev/null; true`);
    for (const w of opened) if (w.pid <= 0) await this.box.display.close(w.id).catch(() => {});
    // Emptied, not removed: the shell session the tools share may have it as its working directory, and would be left in a deleted one.
    await this.box.exec(`mkdir -p '${this.dir}' && find '${this.dir}' -mindepth 1 -maxdepth 1 ! -name '*.desktop' -exec rm -rf {} +`);
    for (const [name, words] of Object.entries(script.files)) {
      const path = `${this.dir}/${name}`;
      await this.box.exec(`mkdir -p "$(dirname '${path}')"`);
      await this.box.writeFile(path, this.t(words));
    }
    for (const [name, from] of Object.entries(script.data ?? {})) {
      const r = await fetch(new URL(`replay-data/${from}`, document.baseURI));
      if (!r.ok) throw new Error(`setting up: ${from}: HTTP ${r.status}`);
      await this.box.writeFile(`${this.dir}/${name}`, new Uint8Array(await r.arrayBuffer()));
    }
    // A play stopped in a folder it made (cd) leaves the shell there.
    await runTool(this.kit, 'bash', { command: `cd '${this.dir}'` });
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
      if (ms <= 0) return resolve();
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
