#!/usr/bin/env node
// Starts the bus of bus.mjs on a Unix socket, with the fake portal of portal.mjs unless --no-portal:
//
//   node session-bus.mjs --listen /tmp/bus [--no-portal] [--quiet]
//   DBUS_SESSION_BUS_ADDRESS=unix:path=/tmp/bus some-client
//
// The portal's answers come from PORTAL_ANSWERS (a JSON list) or, without it, from lines typed on stdin (README.md).
// A script, not a module: h5box's Node.js runtime leaves import.meta.main undefined, so nothing here asks it.
import { Bus } from './bus.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const value = (name) => args[args.indexOf(name) + 1];
const file = flag('--listen') ? value('--listen') : `${process.env.XDG_RUNTIME_DIR ?? '/tmp'}/bus`;
const bus = new Bus({ log: flag('--quiet') ? () => {} : (line) => console.log(line) });
if (!flag('--no-portal')) {
  const { startPortal, answersFrom } = await import('./portal.mjs');
  startPortal(bus, { answer: answersFrom(process.env, process.stdin, (line) => console.log(line)), log: (line) => console.log(`${bus.time()} ${line}`) });
}
await bus.listen(file);
console.log(`DBUS_SESSION_BUS_ADDRESS=unix:path=${file}`);
const stop = () => process.exit(0);
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
