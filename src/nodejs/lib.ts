// The builtins of Node's lib/, by id. They follow the runtime's program in
// its file as data that is never parsed as JavaScript (ScriptContext.data,
// written by tools/nodejs/build.mjs): entries of "<id> <length>\n" and then
// <length> characters of source. Each source is a slice of that one string,
// compiled when it is first required.

export const libSources: Record<string, string> = Object.create(null);

export function loadLib(data: string): void {
  for (let at = 0; at < data.length; ) {
    const nl = data.indexOf('\n', at);
    const space = data.lastIndexOf(' ', nl);
    const start = nl + 1;
    const end = start + Number(data.slice(space + 1, nl));
    libSources[data.slice(at, space)] = data.slice(start, end);
    at = end;
  }
}
