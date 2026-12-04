// Shared wire constants for portals, browser tabs, and capture (kept in a tiny
// zero-dependency module so on-demand bundles like browser.host.js and
// portal.agent.js do not pull the full portal protocol into their source maps).

/** URL path prefix of portals: /__portal__/<box id>/<port>/<path>. */
export const PORTAL_PREFIX = '/__portal__/';
/** Attribute on the injected portal.agent.js tag carrying tab metadata JSON. */
export const AGENT_ATTRIBUTE = 'data-h5box-agent';
/** Message type to register/unregister a browser or automation tab with the portal service worker. */
export const BROWSER_TAB_REGISTER = 'h5box-portal-browser-tab';

export const CAPTURE_MARK = 'h5box-portal-capture-mark';
export const CAPTURE_MARKED = 'h5box-portal-capture-marked';
export const CAPTURE_REQUEST = 'h5box-portal-capture';
/** Where portal.capture.js leaves what it gives (Symbol.for), and the version of it that the shim of this build takes. */
export const CAPTURE_GLOBAL = 'h5box-portal-capture';
export const CAPTURE_VERSION = 1;
