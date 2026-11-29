// A fake org.freedesktop.portal.Desktop on the bus of bus.mjs: the FileChooser interface (OpenFile, SaveFile,
// SaveFiles), its Request objects (the Response signal, Close), Introspect and the version property. The pick is
// not shown to anyone: `answer` decides it (answersFrom: a JSON list in PORTAL_ANSWERS, or lines on stdin).
import readline from 'node:readline';
import { CALL, RETURN, ERROR, SIGNAL, NO_REPLY_EXPECTED } from './wire.mjs';

export const PORTAL = 'org.freedesktop.portal.Desktop';
export const PORTAL_PATH = '/org/freedesktop/portal/desktop';
const CHOOSER = 'org.freedesktop.portal.FileChooser';
const REQUEST = 'org.freedesktop.portal.Request';
const VERSION = 4;
// Response codes (xdg-desktop-portal's org.freedesktop.portal.Request).
export const SUCCESS = 0;
export const CANCELLED = 1;
export const OTHER = 2;

/** `file://` URI of an absolute path, each segment percent-encoded (the portal's form; rfd and GTK decode it). */
export const fileUri = (file) => `file://${file.split('/').map(encodeURIComponent).join('/')}`;

/**
 * Where the answers come from: PORTAL_ANSWERS, a JSON list taken in order, each item a path, a list of paths,
 * "cancel" (response 1), "fail" (response 2) or "leave" (every open request answered 2, then the portal gives up
 * its name, as when the page detaches); PORTAL_DELAY_MS waits that long before each answer (a person picks
 * in more than 300 ms, which WordCraft uses to tell a cancel from a portal that could not show its dialog). Without
 * PORTAL_ANSWERS each request is asked on stdin: paths separated by spaces, an empty line to cancel.
 */
export function answersFrom(env, input, print) {
  const delay = Number(env.PORTAL_DELAY_MS ?? 0);
  const wait = () => new Promise((resolve) => setTimeout(resolve, delay));
  if (env.PORTAL_ANSWERS) {
    const queue = JSON.parse(env.PORTAL_ANSWERS);
    return async () => {
      await wait();
      return queue.length ? queue.shift() : 'cancel';
    };
  }
  const lines = readline.createInterface({ input });
  const pending = [];
  lines.on('line', (line) => pending.shift()?.(line.trim()));
  return (request) =>
    new Promise((resolve) => {
      print(`portal: ${request.method} "${request.title}" ${JSON.stringify(request.options)}: paths separated by spaces, empty to cancel`);
      pending.push((line) => resolve(line === '' ? 'cancel' : line === 'fail' ? 'fail' : line.split(/\s+/)));
    });
}

const XML = `<!DOCTYPE node PUBLIC "-//freedesktop//DTD D-BUS Object Introspection 1.0//EN"
"http://www.freedesktop.org/standards/dbus/1.0/introspect.dtd">
<node>
  <interface name="org.freedesktop.portal.FileChooser">
    <method name="OpenFile"><arg type="s" name="parent_window" direction="in"/><arg type="s" name="title" direction="in"/><arg type="a{sv}" name="options" direction="in"/><arg type="o" name="handle" direction="out"/></method>
    <method name="SaveFile"><arg type="s" name="parent_window" direction="in"/><arg type="s" name="title" direction="in"/><arg type="a{sv}" name="options" direction="in"/><arg type="o" name="handle" direction="out"/></method>
    <method name="SaveFiles"><arg type="s" name="parent_window" direction="in"/><arg type="s" name="title" direction="in"/><arg type="a{sv}" name="options" direction="in"/><arg type="o" name="handle" direction="out"/></method>
    <property name="version" type="u" access="read"/>
  </interface>
  <interface name="org.freedesktop.DBus.Properties">
    <method name="Get"><arg type="s" direction="in"/><arg type="s" direction="in"/><arg type="v" direction="out"/></method>
    <method name="GetAll"><arg type="s" direction="in"/><arg type="a{sv}" direction="out"/></method>
  </interface>
  <interface name="org.freedesktop.DBus.Introspectable"><method name="Introspect"><arg type="s" direction="out"/></method></interface>
  <interface name="org.freedesktop.DBus.Peer"><method name="Ping"/></interface>
</node>
`;
const REQUEST_XML = `<node><interface name="${REQUEST}"><method name="Close"/><signal name="Response"><arg type="u"/><arg type="a{sv}"/></signal></interface></node>\n`;

/** Plain JavaScript of a{sv} options, for the log and for `answer`. */
const plain = (options) => {
  const out = {};
  for (const [k, v] of options) out[k] = v.sig === 'ay' ? new TextDecoder().decode(Uint8Array.from(v.value)).replace(/\0$/, '') : v.value;
  return out;
};

export function startPortal(bus, { answer, log = () => {} }) {
  const requests = new Map(); // object path -> { caller, closed }
  const conn = bus.connectInternal(receive);
  conn.requestName(PORTAL);
  bus.onGone = (name) => {
    for (const [path, req] of requests) if (req.caller === name) (req.closed = true), requests.delete(path);
  };

  const send = (msg) => conn.send(msg);
  const reply = (call, sig, body) => !(call.flags & NO_REPLY_EXPECTED) && send({ type: RETURN, replySerial: call.serial, dest: call.sender, sig, body });
  const fail = (call, name, text) => !(call.flags & NO_REPLY_EXPECTED) && send({ type: ERROR, replySerial: call.serial, dest: call.sender, error: name, sig: 's', body: [text] });

  function receive(msg) {
    if (msg.type !== CALL) return;
    const call = `${msg.iface ?? ''}.${msg.member}`;
    const isRequest = requests.has(msg.path);
    if (msg.path === PORTAL_PATH || isRequest) {
      if (call === 'org.freedesktop.DBus.Introspectable.Introspect') return reply(msg, 's', [isRequest ? REQUEST_XML : XML]);
      if (call === 'org.freedesktop.DBus.Peer.Ping') return reply(msg, '', []);
    }
    if (msg.path === PORTAL_PATH) {
      if (call === 'org.freedesktop.DBus.Properties.Get' && msg.body[0] === CHOOSER && msg.body[1] === 'version') return reply(msg, 'v', [{ sig: 'u', value: VERSION }]);
      if (call === 'org.freedesktop.DBus.Properties.GetAll' && msg.body[0] === CHOOSER) return reply(msg, 'a{sv}', [new Map([['version', { sig: 'u', value: VERSION }]])]);
      if (call === 'org.freedesktop.DBus.Properties.GetAll' && /^org\.freedesktop\.DBus\.(Properties|Introspectable|Peer)$/.test(msg.body[0])) return reply(msg, 'a{sv}', [new Map()]);
      if (call.startsWith('org.freedesktop.DBus.Properties.')) return fail(msg, 'org.freedesktop.DBus.Error.InvalidArgs', `No such interface "${msg.body[0]}"`);
      if (msg.iface === CHOOSER && ['OpenFile', 'SaveFile', 'SaveFiles'].includes(msg.member)) return choose(msg);
    }
    if (isRequest && call === `${REQUEST}.Close`) {
      requests.get(msg.path).closed = true;
      requests.delete(msg.path);
      log(`portal: ${msg.path} closed by the caller`);
      return reply(msg, '', []);
    }
    if (msg.path !== PORTAL_PATH && !isRequest) return fail(msg, 'org.freedesktop.DBus.Error.UnknownObject', `No such object ${msg.path}`);
    return fail(msg, 'org.freedesktop.DBus.Error.UnknownMethod', `No such method ${call}`);
  }

  async function choose(msg) {
    if (msg.sig !== 'ssa{sv}') return fail(msg, 'org.freedesktop.DBus.Error.InvalidArgs', `${msg.member} takes (ssa{sv}), not (${msg.sig})`);
    const [parent, title, options] = msg.body;
    const opts = plain(options);
    const token = typeof opts.handle_token === 'string' ? opts.handle_token : `t${bus.serial}`;
    const path = `${PORTAL_PATH}/request/${msg.sender.slice(1).replace(/\./g, '_')}/${token}`;
    const req = { caller: msg.sender, closed: false };
    requests.set(path, req);
    reply(msg, 'o', [path]);
    const request = { method: msg.member, parent, title, options: opts, caller: msg.sender };
    log(`portal: ${msg.member} from ${msg.sender} parent=${JSON.stringify(parent)}`);
    const picked = await answer(request);
    if (req.closed) return;
    if (picked === 'leave') {
      // The page went away (detach). rfd waits for Response with no time limit and does not watch the name, so every
      // open request is answered 2 first; then the name goes (zbus callers watching NameOwnerChanged stop waiting).
      log('portal: leaves the bus');
      for (const [p, r] of requests) send({ type: SIGNAL, path: p, iface: REQUEST, member: 'Response', dest: r.caller, sig: 'ua{sv}', body: [OTHER, new Map()] });
      requests.clear();
      conn.releaseName(PORTAL);
      return;
    }
    requests.delete(path);
    let code = SUCCESS;
    const results = new Map();
    if (picked === 'cancel') code = CANCELLED;
    else if (picked === 'fail') code = OTHER;
    else {
      const files = [picked].flat();
      results.set('uris', { sig: 'as', value: files.map(fileUri) });
      // The filter the person picked: the one the caller made current, else its first.
      const filter = options.get('current_filter') ?? (options.get('filters')?.value.length ? { sig: '(sa(us))', value: options.get('filters').value[0] } : null);
      if (filter) results.set('current_filter', filter);
    }
    send({ type: SIGNAL, path, iface: REQUEST, member: 'Response', dest: msg.sender, sig: 'ua{sv}', body: [code, results] });
  }
}
