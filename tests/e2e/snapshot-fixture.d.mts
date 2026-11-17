/** A project with sources tracked by git and an installed node_modules, as a tar (snapshot-fixture.mjs). */
export function projectTar(options?: { files?: number; bytes?: number }): {
  tar: Uint8Array;
  sources: number;
  modules: number;
  moduleBytes: number;
};
