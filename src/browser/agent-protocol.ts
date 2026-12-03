// Protocol between the Page Host (src/browser/host.ts) and the Page Agent
// injected into browser/automation tab documents (src/browser/agent.ts).

export const AGENT_HELLO = 'h5box-browser-agent-hello';
export const AGENT_ATTACH = 'h5box-browser-agent-attach';
export const AGENT_GLOBAL = 'h5box-browser-agent';

export interface AgentScriptMeta {
  tabId: string;
  auto: boolean;
  port: number;
  local: 'blank' | 'blocked' | null;
  captureSrc: string;
}

export interface AgentHelloMessage {
  type: typeof AGENT_HELLO;
  tabId: string;
  url: string;
  title: string;
  loaderId: string;
}

export interface InitScriptSpec {
  id: string;
  source: string;
  worldName?: string;
}

export interface AgentAttachMessage {
  type: typeof AGENT_ATTACH;
  tabId: string;
  frameId: string;
  loaderId?: string;
  baseContextId: number;
  initScripts: InitScriptSpec[];
  bindings: { name: string; executionContextName?: string }[];
}

/** Page Host -> Page Agent messages on the per-document MessagePort. */
export type HostToAgent =
  | { type: 'cdp'; id: number; frameId: string; method: string; params: Record<string, unknown> }
  | { type: 'ping'; seq: number }
  | { type: 'history'; delta: number }
  | { type: 'navigate'; url: string }
  | { type: 'reload' }
  | { type: 'setInitScripts'; initScripts: InitScriptSpec[] }
  | { type: 'captureRgba'; id: number; width: number; height: number };

/** Page Agent -> Page Host messages on the per-document MessagePort. */
export type AgentToHost =
  | { type: 'cdp-res'; id: number; result?: unknown; error?: { code: number; message: string } }
  | { type: 'cdp-evt'; method: string; params: Record<string, unknown> }
  | { type: 'pong'; seq: number }
  | { type: 'meta'; frameId: string; url: string; title: string; sameDoc?: boolean }
  | { type: 'child-attached'; frameId: string; parentFrameId: string; url: string; name: string; loaderId: string }
  | { type: 'child-detached'; frameId: string }
  | { type: 'unloading'; frameId: string }
  | { type: 'open-url'; frameId: string; url: string }
  | { type: 'captureRgba-res'; id: number; rgba?: Uint8Array; width?: number; height?: number; error?: string };
