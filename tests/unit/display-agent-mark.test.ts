// The page's notice while an agent operates the display (src/display/agent-mark.ts), in a shadow root of the
// test's own: made hidden, shown with the agent's pointer while it operates, gone again when it does not.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { agentMark, NOTICE, noticeText } from '../../src/display/agent-mark.ts';

interface Node {
  className: string;
  hidden: boolean;
  textContent: string;
  style: Record<string, string>;
  attrs: Record<string, string>;
  children: Node[];
  setAttribute(k: string, v: string): void;
  append(...n: Node[]): void;
}

function fakeRoot() {
  const make = (): Node => ({
    className: '',
    hidden: false,
    textContent: '',
    style: {},
    attrs: {},
    children: [],
    setAttribute(k, v) {
      this.attrs[k] = v;
    },
    append(...n) {
      this.children.push(...n);
    },
  });
  const doc = { createElement: make };
  const root = { ownerDocument: doc, adoptedStyleSheets: [] as unknown[], children: [] as Node[], append: (n: Node) => root.children.push(n) };
  return root;
}

describe('display on a page: the notice while an agent operates', () => {
  it('is hidden until the agent operates; shows its pointer in CSS pixels; goes when it stops', () => {
    const g = globalThis as { CSSStyleSheet?: unknown };
    const had = g.CSSStyleSheet;
    g.CSSStyleSheet ??= class {
      replaceSync(): void {}
    };
    try {
      const root = fakeRoot();
      const mark = agentMark(root as unknown as ShadowRoot, 'busy');
      assert.equal(root.adoptedStyleSheets.length, 1, 'its own sheet');
      const [layer] = root.children;
      const [notice, pointer] = layer.children;
      assert.deepEqual([layer.hidden, notice.textContent, notice.attrs.role], [true, 'busy', 'status']);
      mark.show({ who: 'agent', pointer: { x: 20, y: 40 }, holding: false, wait: 0 }, 2);
      assert.deepEqual([layer.hidden, pointer.hidden, pointer.style.transform], [false, false, 'translate(10px, 20px)']);
      mark.show({ who: 'agent', pointer: null, holding: false, wait: 0 }, 2);
      assert.deepEqual([layer.hidden, pointer.hidden], [false, true], 'a window operation: the notice, no pointer');
      mark.show({ who: 'user', pointer: null, holding: true, wait: 2000 }, 2);
      assert.equal(layer.hidden, true);
      mark.show({ who: null, pointer: null, holding: false, wait: 0 }, 2);
      assert.equal(layer.hidden, true);
    } finally {
      g.CSSStyleSheet = had;
    }
  });

  it('says it in Chinese where the browser\'s language is, else in English', () => {
    assert.equal(noticeText('zh-CN'), NOTICE.zh);
    assert.equal(noticeText('zh'), NOTICE.zh);
    assert.equal(noticeText('en-US'), NOTICE.en);
    assert.equal(noticeText('zhx'), NOTICE.en);
    assert.equal(noticeText(''), NOTICE.en);
  });
});
