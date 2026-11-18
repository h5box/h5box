// What a lite box's worker has for node:zlib, which just-bash's browser build
// imports for gzip, gunzip and zcat (scripts/build.mjs aliases it here). The
// lite box leaves those commands out (service.ts): nothing calls these.

function unavailable(): never {
  throw new Error('compression is not available in a lite box');
}

export const constants = {};
export const gzipSync = unavailable;
export const gunzipSync = unavailable;
