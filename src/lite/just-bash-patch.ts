// What h5box changes in just-bash's browser bundle (docs/lite.md, 补丁), the
// same text for esbuild's bundle (scripts/build.mjs) and for Node running the
// sources (just-bash-register.ts). Each patch replaces a piece of the bundle
// that must occur in it exactly once: one that does not (just-bash changed)
// fails the build or the import, never quietly leaves the old behavior. The
// patches only hand over to the hooks a lite box's worker sets (service.ts):
// the bundle exports them as `h5boxHooks`.

/** The just-bash these patches are written against (package.json pins it). */
export const JUST_BASH_VERSION = '3.6.0';

/** The file patched: just-bash/browser. */
export const JUST_BASH_BROWSER = /[\\/]node_modules[\\/]just-bash[\\/]dist[\\/]bundle[\\/]browser\.js$/;

import type { ExecResult, IFileSystem } from 'just-bash/browser';

/** A script file the shell is about to run (JustBashHooks.script). */
export interface ScriptCall {
  fs: IFileSystem;
  /** The shell's working directory. */
  cwd: string;
  /** The commands the shell has (its own and the custom ones), by name. */
  commands: ReadonlyMap<string, unknown>;
  /** The script, absolute, and its arguments. */
  path: string;
  args: string[];
  /** How many interpreters that are scripts themselves led here: 0 for the script that was run. */
  depth: number;
  /** just-bash's own way: the file as a bash script, its first line, if `#!`, dropped. */
  shell(): Promise<ExecResult>;
  /** Runs command `name` (not a function of the shell) with `args`, and the script's stdin, environment and directory. */
  run(name: string, args: string[]): Promise<ExecResult>;
  /** Runs `path` as a script with `args` (an interpreter that is a script): `depth` one more. */
  script(path: string, args: string[]): Promise<ExecResult>;
}

/** What the patched bundle asks of h5box (`h5boxHooks`, exported from just-bash/browser). */
export interface JustBashHooks {
  /**
   * An output redirection could not open its file: the words of the failure
   * (as strerror gives them), so that only that command fails, with status 1
   * and `bash: FILE: WORDS`, as in bash. Undefined: just-bash's own way, in
   * which an error of the file system ends the whole command line.
   */
  openFailure?: (err: unknown) => string | undefined;
  /**
   * A script file is run (`./x`, `x` on PATH; not `bash x`, which reads it):
   * just-bash would run any as a bash script; this may run the interpreter
   * of its `#!` line instead. Undefined: just-bash's own way.
   */
  script?: (call: ScriptCall) => Promise<ExecResult>;
}

declare module 'just-bash/browser' {
  /** Present once patched (patchJustBash). */
  export const h5boxHooks: JustBashHooks | undefined;
}

interface Patch {
  why: string;
  find: string;
  replace: string;
}

const PATCHES: Patch[] = [
  {
    why: 'a redirection that cannot open its file fails that command, not the command line (openFailure)',
    find: 'catch(l){if(!s)throw l;return{error:X("",`bash: ${t}: cannot open redirect target\n`,1)}}',
    replace: 'catch(l){let h=h5boxHooks.openFailure?.(l);if(!s&&!h)throw l;return{error:X("",`bash: ${t}: ${h??"cannot open redirect target"}\n`,1)}}',
  },
  {
    why: 'a script file runs the interpreter its #! line names (script)',
    find: 'async executeUserScript(t,n,r=""){return f8(this.ctx,t,n,r,s=>this.executeScript(s))}',
    replace:
      'async executeUserScript(t,n,r="",d=0){let f=()=>f8(this.ctx,t,n,r,s=>this.executeScript(s)),h=h5boxHooks.script;' +
      'return h?h({fs:this.ctx.fs,cwd:this.ctx.state.cwd,commands:this.ctx.commands,path:t,args:n,depth:d,shell:f,' +
      'run:(c,a)=>this.runCommand(c,a,a.map(()=>!0),r,!0,!0),script:(p,a)=>this.executeUserScript(p,a,r,d+1)}):f()}',
  },
  // The command line's deadline on the monotonic clock: the wall clock, which time synchronisation steps, ended one early.
  { why: 'the command line starts on the monotonic clock', find: 'startedAt=Date.now();', replace: 'startedAt=performance.now();' }, // wall clock: the text replaced
  {
    why: 'its deadline is checked on the monotonic clock',
    find: 'Date.now()-this.startedAt>this.limits.maxExecutionTimeMs', // wall clock: the text replaced
    replace: 'performance.now()-this.startedAt>this.limits.maxExecutionTimeMs',
  },
  {
    why: 'what is left of its time is on the monotonic clock',
    find: 'maxExecutionTimeMs-(Date.now()-this.startedAt)', // wall clock: the text replaced
    replace: 'maxExecutionTimeMs-(performance.now()-this.startedAt)',
  },
];

/** The hooks' object: declared at the end, read only when commands run. */
const EXPORT = '\nvar h5boxHooks={};export{h5boxHooks};\n';

/** just-bash's browser bundle (`source`, read from `file`) with h5box's patches; throws if one does not fit. */
export function patchJustBash(source: string, file = 'just-bash/dist/bundle/browser.js'): string {
  if (source.includes('h5boxHooks')) throw new Error(`${file}: patched twice`);
  for (const p of PATCHES) {
    const at = source.indexOf(p.find);
    if (at < 0 || source.indexOf(p.find, at + 1) >= 0) {
      throw new Error(
        `${file}: h5box's patch (${p.why}) does not fit: its text occurs ${at < 0 ? 'nowhere' : 'more than once'}. ` +
          `It is written for just-bash ${JUST_BASH_VERSION}; update src/lite/just-bash-patch.ts with just-bash.`,
      );
    }
    source = source.slice(0, at) + p.replace + source.slice(at + p.find.length);
  }
  return source + EXPORT;
}
