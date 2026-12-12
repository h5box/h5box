// Types of record-agent.mjs, for its tests.
export interface ChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: { type: string; properties: Record<string, unknown>; required?: string[] } };
}
export function systemPrompt(lang: 'zh' | 'en', dir: string): string;
export function withTitles(tools: ChatTool[]): ChatTool[];
export function redact(text: string, key: string): string;
export function recordAgent(page: unknown, options: { baseUrl: string; model: string; key: string; maxTurns?: number; save?: (trail: unknown) => void; log?: (line: string) => void }): Promise<unknown>;
