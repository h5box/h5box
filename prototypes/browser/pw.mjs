// Where the probes get Playwright: PLAYWRIGHT=<path to playwright's index.mjs, or a package name>, else `playwright`.
// CHANNEL=chromium runs the full Chromium (site isolation on); without it, Playwright's headless shell (no site
// isolation: cross-site frames share the embedder's process, see docs/architecture.md "浏览器差异").
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const spec = process.env.PLAYWRIGHT ?? 'playwright';
export const { chromium } = await import(path.isAbsolute(spec) ? pathToFileURL(spec).href : spec);
export const launchOptions = (extra = {}) => ({ headless: true, ...(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {}), ...extra });
