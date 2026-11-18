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

/** What the patched bundle asks of h5box (`h5boxHooks`, exported from just-bash/browser). */
export interface JustBashHooks {
  /**
   * An output redirection could not open its file: the words of the failure
   * (as strerror gives them), so that only that command fails, with status 1
   * and `bash: FILE: WORDS`, as in bash. Undefined: just-bash's own way, in
   * which an error of the file system ends the whole command line.
   */
  openFailure?: (err: unknown) => string | undefined;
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
