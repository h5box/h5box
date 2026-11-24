// What the screen shows while an agent operates the display (docs/display.md 操作提示): a mark where the agent put
// the pointer (the system's cursor stays where the user's mouse is), and a notice that an agent is operating. Both
// go when the display says the agent is not (its idle time ran out, or the user took over). Made on the first word
// of an agent; in the screen's shadow root, over the windows, the shell's panel and the desktop's menu, taking no
// pointer events.

import type { Operator } from './arbiter.ts';

/** The notice's text by default: Chinese where the browser's language is, else English. */
export const NOTICE = { zh: 'Agent 正在操作', en: 'An agent is operating' } as const;

const STYLE = `
.agent { position: absolute; inset: 0; z-index: 3; pointer-events: none; overflow: hidden; }
.agent[hidden] { display: none; }
.agent .notice { position: absolute; top: 8px; left: 50%; transform: translateX(-50%); max-width: calc(100% - 32px); box-sizing: border-box;
  padding: 4px 12px 4px 26px; border-radius: 12px; background: rgb(20 20 20 / 86%); color: #fff; box-shadow: 0 0 0 1px #f0a020;
  font: 13px/16px system-ui, -apple-system, "Segoe UI", sans-serif; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.agent .notice::before { content: ""; position: absolute; left: 10px; top: 8px; width: 8px; height: 8px; border-radius: 50%; background: #f0a020; }
.agent .pointer { position: absolute; left: 0; top: 0; width: 22px; height: 22px; margin: -11px 0 0 -11px; box-sizing: border-box; border-radius: 50%;
  border: 3px solid #f0a020; box-shadow: 0 0 0 1px #000, inset 0 0 0 1px #000; transition: transform 80ms linear; }
.agent .pointer::after { content: ""; position: absolute; left: 6px; top: 6px; width: 4px; height: 4px; border-radius: 50%; background: #f0a020; box-shadow: 0 0 0 1px #000; }
.agent .pointer[hidden] { display: none; }
`;

export interface AgentMark {
  /** Shows who operates now: the mark at the agent's pointer (output pixels, at `scale` to a CSS pixel) and the notice, or neither. */
  show(operator: Operator, scale: number): void;
}

/** The mark and notice in `root` (the screen's shadow root), with `text` as the notice. */
export function agentMark(root: ShadowRoot, text: string): AgentMark {
  const doc = root.ownerDocument ?? document;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(STYLE);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  const layer = doc.createElement('div');
  layer.className = 'agent';
  layer.hidden = true;
  const notice = doc.createElement('div');
  notice.className = 'notice';
  notice.setAttribute('role', 'status');
  notice.textContent = text;
  const pointer = doc.createElement('div');
  pointer.className = 'pointer';
  layer.append(notice, pointer);
  root.append(layer);
  return {
    show(operator, scale) {
      layer.hidden = operator.who !== 'agent';
      const at = operator.pointer;
      pointer.hidden = !at;
      if (at) pointer.style.transform = `translate(${at.x / scale}px, ${at.y / scale}px)`;
    },
  };
}

/** The notice's text for the browser's language (navigator.language): Chinese for zh, else English. */
export function noticeText(language = typeof navigator === 'object' ? navigator.language : ''): string {
  return /^zh\b/i.test(language ?? '') ? NOTICE.zh : NOTICE.en;
}
