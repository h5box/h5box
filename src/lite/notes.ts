// What a model is told of a lite box (docs/lite.md): written to the box's
// /etc/h5box/agent.md when it starts, where the agent module reads every
// box's notes (readAgentNotes in src/agent/toolkit.ts), so that local and
// remote toolkits and MCP give it unchanged.

/** The notes for a lite box whose shell has `commands`. */
export function liteNotes(commands: string[]): string {
  return [
    '# This sandbox: a limited shell',
    '',
    'This is a lite sandbox: a bash emulator written in JavaScript, running in a web page. It is not Linux, and it runs no programs:',
    'the browser could not give the full sandbox what it needs, so this limited shell stands in for it.',
    '',
    `- Commands: ${commands.join(', ')}. The shell's builtins (cd, export, set, read, test, [[ ]], source, eval, ...) work as in bash.`,
    '- Not available: git, python, node, npm, pip, compilers, package managers, curl and any network access. Nothing can be installed.',
    '- No servers and no background processes: `&` runs the command in the foreground; there is no job control, kill, ps or trap.',
    '- Each bash call starts where the last one ended (working directory and variables), but functions and aliases do not carry over:',
    '  define them in the same call, or write them to a file and `source` it.',
    '- Pipes are not streamed: each command runs to its end before the next one gets its output.',
    '- Files are kept in memory, from /root (your home) and /tmp; they are gone when the page closes.',
    '- A call stops after 100,000 commands or loop iterations (seq gives at most 100,000 numbers), or when its time is up;',
    '  its output is cut at 16 MiB.',
    '',
  ].join('\n');
}
