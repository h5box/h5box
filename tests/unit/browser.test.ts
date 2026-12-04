// Unit tests for shared in-box browser helpers: Chrome argument parsing,
// box URL classification, and automation-tab CSP relaxation.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  APP_CAPABILITIES,
  APP_PROTOCOL_VERSION,
  classifyBrowserUrl,
  parseChromeArgs,
  relaxAutomationCsp,
} from '../../src/shared/browser.ts';

describe('browser: Chrome argument parsing', () => {
  it('parses Playwright flags, viewport, user-data-dir, headless, positional URLs, and logs unknown flags', () => {
    const parsed = parseChromeArgs([
      '--disable-field-trial-config',
      '--disable-background-networking',
      '--no-first-run',
      '--headless=new',
      '--window-size=1280,720',
      '--user-data-dir=/tmp/pw-profile',
      '--remote-debugging-pipe',
      '--custom-weird-flag=42',
      'about:blank',
    ]);
    assert.deepEqual(parsed, {
      headless: true,
      pipe: true,
      port: null,
      windowWidth: 1280,
      windowHeight: 720,
      userDataDir: '/tmp/pw-profile',
      urls: ['about:blank'],
      unknown: ['--custom-weird-flag=42'],
    });
  });

  it('distinguishes headed vs headless and parses --remote-debugging-port', () => {
    const headed = parseChromeArgs(['--remote-debugging-pipe', '--headless=false']);
    assert.equal(headed.headless, false);
    assert.equal(headed.pipe, true);
    const port = parseChromeArgs(['--remote-debugging-port=9222']);
    assert.equal(port.port, 9222);
    assert.equal(port.pipe, false);
  });
});

describe('browser: URL classification', () => {
  it('allows only about:blank and plain HTTP loopback URLs; blocks external and non-HTTP URLs', () => {
    assert.deepEqual(classifyBrowserUrl(''), { kind: 'blank' });
    assert.deepEqual(classifyBrowserUrl('about:blank'), { kind: 'blank' });
    assert.deepEqual(classifyBrowserUrl('http://localhost:5173/app?a=1#h'), {
      kind: 'box',
      url: 'http://localhost:5173/app?a=1#h',
      host: 'localhost',
      port: 5173,
      path: '/app?a=1#h',
    });
    assert.deepEqual(classifyBrowserUrl('http://127.0.0.1:8080'), {
      kind: 'box',
      url: 'http://127.0.0.1:8080/',
      host: '127.0.0.1',
      port: 8080,
      path: '/',
    });
    assert.deepEqual(classifyBrowserUrl('http://[::1]:3000/x'), {
      kind: 'box',
      url: 'http://[::1]:3000/x',
      host: '[::1]',
      port: 3000,
      path: '/x',
    });
    assert.equal(classifyBrowserUrl('http://localhost').kind, 'box');
    assert.equal(classifyBrowserUrl('https://localhost:5173/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('http://example.com/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('https://example.com/').kind, 'blocked');
    assert.equal(classifyBrowserUrl('file:///etc/passwd').kind, 'blocked');
    assert.equal(classifyBrowserUrl('not a url').kind, 'blocked');
  });
});

describe('browser: automation-tab CSP relaxation', () => {
  const HASH = 'sha256-AbCdEf123456=';

  it('adds unsafe-eval and the page-agent hash to script-src only when present, leaving other directives untouched', () => {
    const csp = "default-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; worker-src 'none'";
    assert.equal(
      relaxAutomationCsp(csp, HASH),
      `default-src 'self'; script-src 'self' 'unsafe-eval' '${HASH}'; connect-src 'self'; img-src 'self' data:; worker-src 'none'`,
    );
  });

  it('falls back to default-src when script-src is absent, drops none, and handles script-src-elem and multiple policies', () => {
    assert.equal(
      relaxAutomationCsp("default-src 'self'; worker-src 'none'", HASH),
      `default-src 'self' 'unsafe-eval' '${HASH}'; worker-src 'none'`,
    );
    assert.equal(
      relaxAutomationCsp("script-src 'none'; img-src 'none'", HASH),
      `script-src 'unsafe-eval' '${HASH}'; img-src 'none'`,
    );
    assert.equal(
      relaxAutomationCsp("default-src 'none'; script-src-elem 'self'", HASH),
      `default-src 'unsafe-eval' '${HASH}'; script-src-elem 'self' '${HASH}'`,
    );
    assert.equal(relaxAutomationCsp("img-src 'self'", HASH), "img-src 'self'");
    // Comma-separated policies relaxed independently; existing tokens not duplicated.
    assert.equal(
      relaxAutomationCsp(`script-src 'self' 'unsafe-eval', default-src 'self'`, HASH),
      `script-src 'self' 'unsafe-eval' '${HASH}', default-src 'self' 'unsafe-eval' '${HASH}'`,
    );
  });
});

describe('browser: App Protocol v1 constants', () => {
  it('exposes protocol version 1 and the complete Stage 3 capability set', () => {
    assert.equal(APP_PROTOCOL_VERSION, 1);
    for (const cap of [
      'multiWindow',
      'frameless',
      'dragRegion',
      'menu',
      'fileDrop',
      'fileDialog',
      'messageDialog',
      'confirmDialog',
      'clipboard',
    ] as const) {
      assert.ok(APP_CAPABILITIES.includes(cap), `missing capability ${cap}`);
    }
  });
});
