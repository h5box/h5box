#!/bin/sh
# Starts session-bus.mjs with the fake portal, runs portal-demo once per command against it, stops the bus and prints its log.
#
#   prototypes/portal-chooser/run.sh <portal-demo> [command...]
#
# NODE (default node) runs the bus; BUS_DIR (default a new mktemp -d) holds the socket and bus.log; PORTAL_ANSWERS and
# PORTAL_DELAY_MS pass to the fake portal (default: the answers for the default commands, 400 ms each). NO_PORTAL=1
# starts the bus without the portal. In a box, the same script runs under BusyBox sh with NODE=node.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
demo=$1
shift
[ $# -gt 0 ] || set -- open open-many folder save save probe craft-save craft-save-close
dir=${BUS_DIR:-$(mktemp -d)}
: "${PORTAL_ANSWERS=[\"/tmp/a b.txt\", [\"/tmp/x.md\", \"/tmp/y.txt\"], \"/tmp\", \"/tmp/out.txt\", \"cancel\", \"/tmp/craft.txt\"]}"
: "${PORTAL_DELAY_MS=400}"
export PORTAL_ANSWERS PORTAL_DELAY_MS
flags=
[ -z "${NO_PORTAL:-}" ] || flags=--no-portal
: >"$dir/bus.log"
"${NODE:-node}" "$here/session-bus.mjs" --listen "$dir/bus" $flags >>"$dir/bus.log" 2>&1 </dev/null &
bus=$!
trap 'kill $bus 2>/dev/null || true' EXIT
until grep -q DBUS_SESSION_BUS_ADDRESS "$dir/bus.log" 2>/dev/null; do
  kill -0 $bus 2>/dev/null || { cat "$dir/bus.log"; exit 1; }
  sleep 0.2
done
export DBUS_SESSION_BUS_ADDRESS="unix:path=$dir/bus"
for cmd in "$@"; do
  echo "=== $cmd" >>"$dir/bus.log"
  case $cmd in
    craft-save-close) "$demo" craft-save --close-after 100 || echo "exit $?" ;;
    *) "$demo" "$cmd" || echo "exit $?" ;;
  esac
done
kill $bus
wait $bus 2>/dev/null || true
trap - EXIT
cat "$dir/bus.log"
